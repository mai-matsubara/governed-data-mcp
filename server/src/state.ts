/**
 * Durable state shared by the MCP server and the approvals CLI (separate processes):
 * the audit log (hash-chained), action requests, and executed refunds.
 *
 * SQLite in WAL mode; every write is its own IMMEDIATE transaction, so the hash chain
 * stays linear even when both processes append.
 */
import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";

export interface AuditInput {
  ts: string;
  subject: string;
  role: string;
  /** "mcp" for tool calls, "cli" for approvals. */
  channel: string;
  tool: string;
  args: unknown;
  decision: string;
  reasons: string[];
  rowCount?: number;
  requestId?: string;
  traceId?: string;
  /** Registered agent that acted for the subject, if any. */
  agent?: string;
  /** OAuth client the call came through, if known. */
  clientId?: string;
}

export interface AuditEntry extends AuditInput {
  seq: number;
  prevHash: string;
  hash: string;
}

export type RequestStatus = "pending" | "approved" | "rejected" | "executed";

export interface ActionRequest {
  id: string;
  action: string;
  args: Record<string, unknown>;
  argsHash: string;
  requester: string;
  requesterRole: string;
  /** Agent the request came through; execution must come through the same one. */
  requesterAgent: string | null;
  createdAt: string;
  expiresAt: string;
  status: RequestStatus;
  approvedBy: string | null;
  autoApproved: boolean;
  decidedAt: string | null;
  executedAt: string | null;
  amount: number | null;
}

const GENESIS = "0".repeat(64);

export class State {
  readonly db: DatabaseSync;

  constructor(path: string) {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS audit (
        seq INTEGER PRIMARY KEY,
        ts TEXT NOT NULL,
        subject TEXT NOT NULL,
        role TEXT NOT NULL,
        channel TEXT NOT NULL,
        tool TEXT NOT NULL,
        args TEXT NOT NULL,
        decision TEXT NOT NULL,
        reasons TEXT NOT NULL,
        row_count INTEGER,
        request_id TEXT,
        trace_id TEXT,
        prev_hash TEXT NOT NULL,
        hash TEXT NOT NULL,
        agent TEXT,
        client_id TEXT
      );
      CREATE INDEX IF NOT EXISTS audit_subject_day ON audit (subject, ts);
      CREATE TABLE IF NOT EXISTS requests (
        id TEXT PRIMARY KEY,
        action TEXT NOT NULL,
        args TEXT NOT NULL,
        args_hash TEXT NOT NULL,
        requester TEXT NOT NULL,
        requester_role TEXT NOT NULL,
        created_at TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        status TEXT NOT NULL,
        approved_by TEXT,
        auto_approved INTEGER NOT NULL DEFAULT 0,
        decided_at TEXT,
        executed_at TEXT,
        amount REAL,
        requester_agent TEXT
      );
      CREATE TABLE IF NOT EXISTS refunds_issued (
        request_id TEXT PRIMARY KEY,
        order_id INTEGER NOT NULL,
        amount REAL NOT NULL,
        reason TEXT NOT NULL,
        issued_by TEXT NOT NULL,
        approved_by TEXT NOT NULL,
        issued_at TEXT NOT NULL
      );
    `);
    // State files from before agents existed: add the columns (old rows keep NULL, and their hashes
    // stay valid because the agent fields enter the hash only when set).
    this.addColumn("audit", "agent", "TEXT");
    this.addColumn("audit", "client_id", "TEXT");
    this.addColumn("requests", "requester_agent", "TEXT");
  }

  private addColumn(table: string, column: string, type: string) {
    const cols = this.db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
    if (!cols.some((c) => c.name === column)) this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
  }

  close() {
    this.db.close();
  }

  private tx<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const out = fn();
      this.db.exec("COMMIT");
      return out;
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
  }

  // ---- audit --------------------------------------------------------------

  append(e: AuditInput): AuditEntry {
    return this.tx(() => {
      const last = this.db.prepare("SELECT seq, hash FROM audit ORDER BY seq DESC LIMIT 1").get() as
        | { seq: number; hash: string }
        | undefined;
      const seq = (last?.seq ?? 0) + 1;
      const prevHash = last?.hash ?? GENESIS;
      const body = auditBody({ ...e, seq });
      const hash = sha256(prevHash + body);
      this.db
        .prepare(
          `INSERT INTO audit (seq, ts, subject, role, channel, tool, args, decision, reasons, row_count, request_id, trace_id, prev_hash, hash, agent, client_id)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          seq, e.ts, e.subject, e.role, e.channel, e.tool, canonical(e.args ?? null), e.decision,
          JSON.stringify(e.reasons), e.rowCount ?? null, e.requestId ?? null, e.traceId ?? null, prevHash, hash,
          e.agent ?? null, e.clientId ?? null,
        );
      return { ...e, seq, prevHash, hash };
    });
  }

  entries(): AuditEntry[] {
    const rows = this.db.prepare("SELECT * FROM audit ORDER BY seq").all() as Record<string, unknown>[];
    return rows.map(rowToEntry);
  }

  /** Recomputes the chain. Returns the first broken sequence number, or null if intact. */
  verify(): { ok: true; count: number } | { ok: false; seq: number; problem: string } {
    let prev = GENESIS;
    let expectSeq = 1;
    const all = this.entries();
    for (const e of all) {
      if (e.seq !== expectSeq) return { ok: false, seq: e.seq, problem: `expected seq ${expectSeq}` };
      if (e.prevHash !== prev) return { ok: false, seq: e.seq, problem: "prev_hash does not match previous entry" };
      const hash = sha256(prev + auditBody(e));
      if (hash !== e.hash) return { ok: false, seq: e.seq, problem: "entry content does not match its hash" };
      prev = e.hash;
      expectSeq++;
    }
    return { ok: true, count: all.length };
  }

  /** Usage for quotas: tool calls and rows returned today (UTC) for one subject. */
  usageToday(subject: string, tool: string, day: string, agent?: string): { calls: number; rows: number } {
    const byAgent = agent === undefined ? "" : " AND agent = ?";
    const r = this.db
      .prepare(
        `SELECT count(*) AS calls, coalesce(sum(row_count), 0) AS rows FROM audit WHERE subject = ? AND tool = ? AND substr(ts, 1, 10) = ?${byAgent}`,
      )
      .get(...[subject, tool, day, ...(agent === undefined ? [] : [agent])]) as { calls: number; rows: number };
    return { calls: Number(r.calls), rows: Number(r.rows) };
  }

  // ---- action requests ----------------------------------------------------

  insertRequest(r: ActionRequest) {
    this.db
      .prepare(
        `INSERT INTO requests (id, action, args, args_hash, requester, requester_role, created_at, expires_at, status, approved_by, auto_approved, decided_at, executed_at, amount, requester_agent)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        r.id, r.action, canonical(r.args), r.argsHash, r.requester, r.requesterRole, r.createdAt, r.expiresAt,
        r.status, r.approvedBy, r.autoApproved ? 1 : 0, r.decidedAt, r.executedAt, r.amount, r.requesterAgent,
      );
  }

  getRequest(id: string): ActionRequest | undefined {
    const row = this.db.prepare("SELECT * FROM requests WHERE id = ?").get(id) as Record<string, unknown> | undefined;
    return row ? rowToRequest(row) : undefined;
  }

  listRequests(status?: RequestStatus): ActionRequest[] {
    const rows = (
      status
        ? this.db.prepare("SELECT * FROM requests WHERE status = ? ORDER BY created_at").all(status)
        : this.db.prepare("SELECT * FROM requests ORDER BY created_at").all()
    ) as Record<string, unknown>[];
    return rows.map(rowToRequest);
  }

  /** Moves a request from `from` to `to`; returns false if it was no longer in `from` (lost race). */
  transition(id: string, from: RequestStatus, to: RequestStatus, fields: Partial<Record<"approved_by" | "decided_at" | "executed_at", string>>): boolean {
    const sets = ["status = ?", ...Object.keys(fields).map((k) => `${k} = ?`)].join(", ");
    const res = this.db
      .prepare(`UPDATE requests SET ${sets} WHERE id = ? AND status = ?`)
      .run(to, ...Object.values(fields), id, from);
    return Number(res.changes) === 1;
  }

  requestsToday(requester: string, action: string, day: string): { count: number; autoApprovedTotal: number } {
    const r = this.db
      .prepare(
        `SELECT count(*) AS n, coalesce(sum(CASE WHEN auto_approved = 1 THEN amount ELSE 0 END), 0) AS auto_total
         FROM requests WHERE requester = ? AND action = ? AND substr(created_at, 1, 10) = ?`,
      )
      .get(requester, action, day) as { n: number; auto_total: number };
    return { count: Number(r.n), autoApprovedTotal: Number(r.auto_total) };
  }

  recordRefund(r: { requestId: string; orderId: number; amount: number; reason: string; issuedBy: string; approvedBy: string; issuedAt: string }) {
    this.db
      .prepare("INSERT INTO refunds_issued VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(r.requestId, r.orderId, r.amount, r.reason, r.issuedBy, r.approvedBy, r.issuedAt);
  }

  executeAtomically(fn: () => void) {
    this.tx(fn);
  }
}

export function sha256(s: string): string {
  return createHash("sha256").update(s).digest("hex");
}

/** JSON with sorted keys, so equal arguments always hash the same. */
export function canonical(v: unknown): string {
  return JSON.stringify(sortKeys(v));
}

function sortKeys(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(sortKeys);
  if (v && typeof v === "object") {
    return Object.fromEntries(Object.keys(v as object).sort().map((k) => [k, sortKeys((v as Record<string, unknown>)[k])]));
  }
  return v;
}

function auditBody(e: AuditInput & { seq: number }): string {
  return canonical({
    seq: e.seq, ts: e.ts, subject: e.subject, role: e.role, channel: e.channel, tool: e.tool,
    args: e.args ?? null, decision: e.decision, reasons: e.reasons, rowCount: e.rowCount ?? null,
    requestId: e.requestId ?? null, traceId: e.traceId ?? null,
    // Only when present, so entries written before agents existed keep their hashes.
    ...(e.agent !== undefined ? { agent: e.agent } : {}),
    ...(e.clientId !== undefined ? { clientId: e.clientId } : {}),
  });
}

function rowToEntry(r: Record<string, unknown>): AuditEntry {
  return {
    seq: Number(r.seq),
    ts: String(r.ts),
    subject: String(r.subject),
    role: String(r.role),
    channel: String(r.channel),
    tool: String(r.tool),
    args: JSON.parse(String(r.args)),
    decision: String(r.decision),
    reasons: JSON.parse(String(r.reasons)),
    rowCount: r.row_count === null ? undefined : Number(r.row_count),
    requestId: r.request_id === null ? undefined : String(r.request_id),
    traceId: r.trace_id === null ? undefined : String(r.trace_id),
    ...(r.agent == null ? {} : { agent: String(r.agent) }),
    ...(r.client_id == null ? {} : { clientId: String(r.client_id) }),
    prevHash: String(r.prev_hash),
    hash: String(r.hash),
  };
}

function rowToRequest(r: Record<string, unknown>): ActionRequest {
  return {
    id: String(r.id),
    action: String(r.action),
    args: JSON.parse(String(r.args)),
    argsHash: String(r.args_hash),
    requester: String(r.requester),
    requesterRole: String(r.requester_role),
    requesterAgent: r.requester_agent == null ? null : String(r.requester_agent),
    createdAt: String(r.created_at),
    expiresAt: String(r.expires_at),
    status: String(r.status) as RequestStatus,
    approvedBy: r.approved_by === null ? null : String(r.approved_by),
    autoApproved: Number(r.auto_approved) === 1,
    decidedAt: r.decided_at === null ? null : String(r.decided_at),
    executedAt: r.executed_at === null ? null : String(r.executed_at),
    amount: r.amount === null ? null : Number(r.amount),
  };
}
