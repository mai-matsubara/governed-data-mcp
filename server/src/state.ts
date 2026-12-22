/**
 * The SQLite store: one state file, shared by the processes on one machine (the MCP server and the
 * approvals CLI, or several servers). SQLite in WAL mode; every write is one IMMEDIATE
 * transaction, which takes the file's write lock at the start, so checks and writes from any
 * process on the file are serialized and the hash chain stays linear.
 *
 * Within one process the calls share one connection, so they also go through one queue: a
 * transaction that awaits must not let another call's statements in between.
 */
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  auditBody,
  canonical,
  GENESIS,
  rowToEntry,
  rowToRequest,
  sha256,
  verifyChain,
  rowToPayment,
  rowToRefund,
  rowToSlot,
  rowToWaiter,
  type ActionRequest,
  type AuditEntry,
  type Payment,
  type Refund,
  type AuditInput,
  type Fields,
  type FleetTx,
  type RequestStatus,
  type Store,
  type Tx,
  type Usage,
} from "./store.js";

export * from "./store.js";

export class State implements Store {
  readonly kind = "sqlite" as const;
  readonly db: DatabaseSync;
  private queue: Promise<unknown> = Promise.resolve();
  private readonly tx: Tx;

  constructor(path: string) {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    // Several processes may open a new file at once: wait for the lock (busy_timeout first), and
    // create the schema in one IMMEDIATE transaction.
    this.db.exec("PRAGMA busy_timeout = 5000");
    // Switching to WAL needs the file to itself and does not wait for it: retry for a while.
    retryLocked(() => this.db.exec("PRAGMA journal_mode = WAL"));
    retryLocked(() => this.db.exec("BEGIN IMMEDIATE"));
    this.db.exec(`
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
      -- Quota held by queries still running: counted with the audit log, so queries that run at
      -- the same time cannot all pass the same check. Removed in the transaction that writes the
      -- query's audit entry.
      CREATE TABLE IF NOT EXISTS quota_reservations (
        id TEXT PRIMARY KEY,
        subject TEXT NOT NULL,
        agent TEXT,
        tool TEXT NOT NULL,
        day TEXT NOT NULL,
        rows INTEGER NOT NULL, -- unused since ADR 0011: rows are charged when the query settles
        -- A process that dies mid-query leaves its reservation behind; it stops counting here.
        expires_at TEXT NOT NULL
      );
      -- Refunds to send to the payment provider (ADR 0012).
      CREATE TABLE IF NOT EXISTS payment_outbox (
        request_id TEXT PRIMARY KEY,
        order_id INTEGER NOT NULL,
        amount REAL NOT NULL,
        status TEXT NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0,
        next_attempt_at TEXT NOT NULL,
        lease_until TEXT,
        claimed_by TEXT,
        last_error TEXT,
        provider_ref TEXT,
        created_at TEXT NOT NULL,
        sent_at TEXT
      );
      -- Database slots held and awaited by queries, for the whole fleet (ADR 0014).
      CREATE TABLE IF NOT EXISTS fleet_slots (
        id TEXT PRIMARY KEY,
        team TEXT,
        priority TEXT NOT NULL,
        server_id TEXT NOT NULL,
        agent TEXT,
        acquired_at INTEGER NOT NULL,
        lease_until INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS fleet_waiters (
        id TEXT PRIMARY KEY,
        team TEXT,
        priority TEXT NOT NULL,
        server_id TEXT NOT NULL,
        agent TEXT,
        enqueued_at INTEGER NOT NULL,
        lease_until INTEGER NOT NULL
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
    this.addColumn("requests", "idempotency_key", "TEXT");
    this.db.exec(
      "CREATE UNIQUE INDEX IF NOT EXISTS requests_idempotency ON requests (requester, idempotency_key) WHERE idempotency_key IS NOT NULL",
    );
    this.db.exec("COMMIT");
    this.tx = sqliteTx(this.db);
  }

  private addColumn(table: string, column: string, type: string) {
    const cols = this.db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
    if (!cols.some((c) => c.name === column)) this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
  }

  async close() {
    await this.queue.catch(() => {});
    this.db.close();
  }

  /** One call at a time on this connection. */
  private serial<T>(fn: () => Promise<T> | T): Promise<T> {
    const run = this.queue.then(fn);
    this.queue = run.catch(() => {});
    return run;
  }

  write<T>(fn: (t: Tx) => Promise<T>): Promise<T> {
    return this.serial(async () => {
      this.db.exec("BEGIN IMMEDIATE");
      try {
        const out = await fn(this.tx);
        this.db.exec("COMMIT");
        return out;
      } catch (e) {
        this.db.exec("ROLLBACK");
        throw e;
      }
    });
  }

  append(fn: (t: Tx) => Promise<AuditInput>): Promise<AuditEntry> {
    return this.write(async (t) => {
      const e = await fn(t);
      const last = this.db.prepare("SELECT seq, hash FROM audit ORDER BY seq DESC LIMIT 1").get() as
        | { seq: number; hash: string }
        | undefined;
      const seq = (last?.seq ?? 0) + 1;
      const prevHash = last?.hash ?? GENESIS;
      const hash = sha256(prevHash + auditBody({ ...e, seq }));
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

  entries(): Promise<AuditEntry[]> {
    return this.serial(() => (this.db.prepare("SELECT * FROM audit ORDER BY seq").all() as Record<string, unknown>[]).map(rowToEntry));
  }

  async verify() {
    return verifyChain(await this.entries());
  }

  getRequest(id: string): Promise<ActionRequest | undefined> {
    return this.serial(() => this.tx.getRequest(id));
  }

  listRequests(status?: RequestStatus): Promise<ActionRequest[]> {
    return this.serial(() => {
      const rows = (
        status
          ? this.db.prepare("SELECT * FROM requests WHERE status = ? ORDER BY created_at").all(status)
          : this.db.prepare("SELECT * FROM requests ORDER BY created_at").all()
      ) as Record<string, unknown>[];
      return rows.map(rowToRequest);
    });
  }

  usageToday(subject: string, tool: string, day: string, agent?: string, now = new Date().toISOString()): Promise<Usage> {
    return this.serial(() => this.tx.usageToday(subject, tool, day, agent, now));
  }

  refundedTotal(orderId: number): Promise<number> {
    return this.serial(() => this.tx.refundedTotal(orderId));
  }

  refunds(): Promise<Refund[]> {
    return this.serial(() => (this.db.prepare("SELECT * FROM refunds_issued ORDER BY issued_at, request_id").all() as Record<string, unknown>[]).map(rowToRefund));
  }

  claimPayments(worker: string, n: number, now: string, leaseUntil: string): Promise<Payment[]> {
    return this.write(async () => {
      const due = this.db
        .prepare(
          `SELECT request_id FROM payment_outbox WHERE status = 'pending' AND next_attempt_at <= ? AND (lease_until IS NULL OR lease_until < ?)
           ORDER BY next_attempt_at LIMIT ?`,
        )
        .all(now, now, n) as { request_id: string }[];
      const update = this.db.prepare("UPDATE payment_outbox SET lease_until = ?, claimed_by = ?, attempts = attempts + 1 WHERE request_id = ?");
      for (const d of due) update.run(leaseUntil, worker, d.request_id);
      const get = this.db.prepare("SELECT * FROM payment_outbox WHERE request_id = ?");
      return due.map((d) => rowToPayment(get.get(d.request_id) as Record<string, unknown>));
    });
  }

  paymentSent(requestId: string, providerRef: string, now: string): Promise<void> {
    return this.write(async () => {
      this.db
        .prepare("UPDATE payment_outbox SET status = 'sent', provider_ref = ?, sent_at = ?, lease_until = NULL, last_error = NULL WHERE request_id = ? AND status <> 'sent'")
        .run(providerRef, now, requestId);
    });
  }

  paymentFailed(requestId: string, error: string, nextAttemptAt: string | null): Promise<void> {
    return this.write(async () => {
      this.db
        .prepare(
          `UPDATE payment_outbox SET status = CASE WHEN ? IS NULL THEN 'dead' ELSE status END, next_attempt_at = coalesce(?, next_attempt_at),
           lease_until = NULL, last_error = ? WHERE request_id = ? AND status = 'pending'`,
        )
        .run(nextAttemptAt, nextAttemptAt, error.slice(0, 500), requestId);
    });
  }

  requeuePayment(requestId: string, now: string): Promise<boolean> {
    return this.write(async () => {
      const r = this.db
        .prepare("UPDATE payment_outbox SET status = 'pending', next_attempt_at = ?, lease_until = NULL WHERE request_id = ? AND status = 'dead'")
        .run(now, requestId);
      return Number(r.changes) === 1;
    });
  }

  payment(requestId: string): Promise<Payment | null> {
    return this.serial(() => {
      const r = this.db.prepare("SELECT * FROM payment_outbox WHERE request_id = ?").get(requestId) as Record<string, unknown> | undefined;
      return r ? rowToPayment(r) : null;
    });
  }

  payments(): Promise<Payment[]> {
    return this.serial(() => (this.db.prepare("SELECT * FROM payment_outbox ORDER BY created_at, request_id").all() as Record<string, unknown>[]).map(rowToPayment));
  }
}

function retryLocked(fn: () => void, waitMs = 10_000) {
  const until = Date.now() + waitMs;
  for (;;) {
    try {
      return fn();
    } catch (e) {
      if (!/locked|busy/i.test(String((e as Error).message)) || Date.now() > until) throw e;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20 + Math.random() * 30);
    }
  }
}

function sqliteTx(db: DatabaseSync): Tx {
  return {
    // The IMMEDIATE transaction already holds the file's only write lock.
    async lock() {},

    async usageToday(subject, tool, day, agent, now) {
      const byAgent = agent === undefined ? "" : " AND agent = ?";
      const params = [subject, tool, day, ...(agent === undefined ? [] : [agent])];
      const r = db
        .prepare(
          `SELECT count(*) AS calls, coalesce(sum(row_count), 0) AS rows FROM audit
           WHERE subject = ? AND tool = ? AND substr(ts, 1, 10) = ?${byAgent} AND decision <> 'busy'`,
        )
        .get(...params) as { calls: number; rows: number };
      const held = db
        .prepare(`SELECT count(*) AS calls FROM quota_reservations WHERE subject = ? AND tool = ? AND day = ?${byAgent} AND expires_at > ?`)
        .get(...params, now) as { calls: number };
      return { calls: Number(r.calls) + Number(held.calls), rows: Number(r.rows) };
    },

    async reserve(r) {
      db.prepare("INSERT INTO quota_reservations (id, subject, agent, tool, day, rows, expires_at) VALUES (?, ?, ?, ?, ?, 0, ?)").run(
        r.id, r.subject, r.agent ?? null, r.tool, r.day, r.expiresAt,
      );
    },

    async release(id) {
      db.prepare("DELETE FROM quota_reservations WHERE id = ?").run(id);
    },

    // Reservations are rows here, deleted by release; there is no day counter to undo.
    async unreserve() {},

    async requestsToday(requester, action, day) {
      const r = db
        .prepare(
          `SELECT count(*) AS n, coalesce(sum(CASE WHEN auto_approved = 1 THEN amount ELSE 0 END), 0) AS auto_total
           FROM requests WHERE requester = ? AND action = ? AND substr(created_at, 1, 10) = ?`,
        )
        .get(requester, action, day) as { n: number; auto_total: number };
      return { count: Number(r.n), autoApprovedTotal: Number(r.auto_total) };
    },

    async requestByKey(requester, key) {
      const row = db.prepare("SELECT * FROM requests WHERE requester = ? AND idempotency_key = ?").get(requester, key) as
        | Record<string, unknown>
        | undefined;
      return row ? rowToRequest(row) : undefined;
    },

    async getRequest(id) {
      const row = db.prepare("SELECT * FROM requests WHERE id = ?").get(id) as Record<string, unknown> | undefined;
      return row ? rowToRequest(row) : undefined;
    },

    async insertRequest(r) {
      db.prepare(
        `INSERT INTO requests (id, action, args, args_hash, requester, requester_role, created_at, expires_at, status, approved_by, auto_approved, decided_at, executed_at, amount, requester_agent, idempotency_key)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        r.id, r.action, canonical(r.args), r.argsHash, r.requester, r.requesterRole, r.createdAt, r.expiresAt,
        r.status, r.approvedBy, r.autoApproved ? 1 : 0, r.decidedAt, r.executedAt, r.amount, r.requesterAgent,
        r.idempotencyKey ?? null,
      );
    },

    async transition(id: string, from: RequestStatus, to: RequestStatus, fields: Fields) {
      const sets = ["status = ?", ...Object.keys(fields).map((k) => `${k} = ?`)].join(", ");
      const res = db.prepare(`UPDATE requests SET ${sets} WHERE id = ? AND status = ?`).run(to, ...Object.values(fields), id, from);
      return Number(res.changes) === 1;
    },

    async refundedTotal(orderId) {
      return Number((db.prepare("SELECT coalesce(sum(amount), 0) AS s FROM refunds_issued WHERE order_id = ?").get(orderId) as { s: number }).s);
    },

    async recordRefund(r) {
      db.prepare("INSERT INTO refunds_issued VALUES (?, ?, ?, ?, ?, ?, ?)").run(
        r.requestId, r.orderId, r.amount, r.reason, r.issuedBy, r.approvedBy, r.issuedAt,
      );
    },

    fleet: sqliteFleet(db),

    async enqueuePayment(p) {
      db.prepare("INSERT INTO payment_outbox (request_id, order_id, amount, status, next_attempt_at, created_at) VALUES (?, ?, ?, 'pending', ?, ?)").run(
        p.requestId, p.orderId, p.amount, p.createdAt, p.createdAt,
      );
    },
  };
}

function sqliteFleet(db: DatabaseSync): FleetTx {
  const ins = (table: string, cols: string[], rows: Record<string, unknown>[]) => {
    const st = db.prepare(`INSERT INTO ${table} (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`);
    for (const r of rows) st.run(...(cols.map((c) => r[c] ?? null) as (string | number | null)[]));
  };
  const del = (table: string, ids: string[]) => {
    const st = db.prepare(`DELETE FROM ${table} WHERE id = ?`);
    for (const id of ids) st.run(id);
  };
  return {
    // The IMMEDIATE transaction already holds the file's only write lock.
    async lock() {},
    async notify() {},
    async expireSlots(now) {
      const gone = (db.prepare("SELECT * FROM fleet_slots WHERE lease_until <= ?").all(now) as Record<string, unknown>[]).map(rowToSlot);
      db.prepare("DELETE FROM fleet_slots WHERE lease_until <= ?").run(now);
      return gone;
    },
    async expireWaiters(now) {
      db.prepare("DELETE FROM fleet_waiters WHERE lease_until <= ?").run(now);
    },
    async addWaiters(ws) {
      ins("fleet_waiters", ["id", "team", "priority", "server_id", "agent", "enqueued_at", "lease_until"],
        ws.map((w) => ({ id: w.id, team: w.team, priority: w.priority, server_id: w.serverId, agent: w.agent, enqueued_at: w.enqueuedAt, lease_until: w.leaseUntil })));
    },
    async removeWaiters(ids) {
      del("fleet_waiters", ids);
    },
    async refreshWaiters(serverId, leaseUntil) {
      db.prepare("UPDATE fleet_waiters SET lease_until = ? WHERE server_id = ?").run(leaseUntil, serverId);
    },
    async renewSlots(ids, leaseUntil) {
      const st = db.prepare("UPDATE fleet_slots SET lease_until = ? WHERE id = ?");
      return ids.filter((id) => Number(st.run(leaseUntil, id).changes) === 1);
    },
    async removeSlots(ids) {
      del("fleet_slots", ids);
    },
    async waiters() {
      return (db.prepare("SELECT * FROM fleet_waiters").all() as Record<string, unknown>[]).map(rowToWaiter);
    },
    async slots() {
      return (db.prepare("SELECT id, team FROM fleet_slots").all() as { id: string; team: string | null }[]).map((r) => ({ id: r.id, team: r.team }));
    },
    async addSlots(slots) {
      ins("fleet_slots", ["id", "team", "priority", "server_id", "agent", "acquired_at", "lease_until"],
        slots.map((s) => ({ id: s.id, team: s.team, priority: s.priority, server_id: s.serverId, agent: s.agent, acquired_at: s.acquiredAt, lease_until: s.leaseUntil })));
    },
  };
}
