/**
 * The Postgres store: state shared by several servers (ADR 0011).
 *
 * Its own login (`gdm_state`, made by `gdm pg-state-setup`) owns one schema and has no privilege on
 * the data tables; the data gateway (pg.ts) has none on the state. Transactions run at READ
 * COMMITTED and lock what they check before they read it:
 *
 *   - a quota row per (person, agent, tool, day): the query count, the reservation, the rows a
 *     result may still use;
 *   - a row per (requester, day): the request count, the auto-approved total, idempotency keys;
 *   - a row per order: what is left to refund.
 *
 * None of these rows exists before the first call of the day or the first refund of an order, and
 * SELECT ... FOR UPDATE locks nothing when there is no row; so each lock first inserts its row
 * (ON CONFLICT DO NOTHING), then locks it. Constraints hold even if a check were missed: a quota
 * row cannot reserve more calls than its limit, an order cannot be refunded past its amount, an
 * idempotency key is unique per person, and no two audit entries share a previous hash.
 *
 * The audit chain has one head row. Every append locks it last (after the business rows, so the
 * lock order is always the same and two appends cannot deadlock), reads the previous hash from it,
 * and moves it. Entries are therefore one chain in commit order across all servers.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { dirname } from "node:path";
import pg from "pg";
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
  type FleetTx,
  type AuditEntry,
  type Payment,
  type Refund,
  type AuditInput,
  type RequestStatus,
  type Store,
  type Tx,
  type Usage,
} from "./store.js";

const q = (id: string) => `"${id.replace(/"/g, '""')}"`;

function schemaSql(s: string): string {
  const S = q(s);
  return `
    CREATE SCHEMA IF NOT EXISTS ${S};
    CREATE TABLE IF NOT EXISTS ${S}.audit (
      seq bigint PRIMARY KEY,
      ts text NOT NULL,
      day text GENERATED ALWAYS AS (substr(ts, 1, 10)) STORED,
      subject text NOT NULL,
      role text NOT NULL,
      channel text NOT NULL,
      tool text NOT NULL,
      args text NOT NULL,
      decision text NOT NULL,
      reasons text NOT NULL,
      row_count integer,
      request_id text,
      trace_id text,
      prev_hash text NOT NULL UNIQUE,
      hash text NOT NULL UNIQUE,
      agent text,
      client_id text
    );
    CREATE INDEX IF NOT EXISTS audit_usage ON ${S}.audit (subject, tool, day);
    CREATE TABLE IF NOT EXISTS ${S}.audit_head (
      id integer PRIMARY KEY CHECK (id = 1),
      seq bigint NOT NULL,
      hash text NOT NULL
    );
    INSERT INTO ${S}.audit_head VALUES (1, 0, '${GENESIS}') ON CONFLICT DO NOTHING;
    CREATE TABLE IF NOT EXISTS ${S}.requests (
      id text PRIMARY KEY,
      action text NOT NULL,
      args text NOT NULL,
      args_hash text NOT NULL,
      requester text NOT NULL,
      requester_role text NOT NULL,
      requester_agent text,
      created_at text NOT NULL,
      expires_at text NOT NULL,
      status text NOT NULL CHECK (status IN ('pending', 'approved', 'rejected', 'executed')),
      approved_by text,
      auto_approved boolean NOT NULL DEFAULT false,
      decided_at text,
      executed_at text,
      amount double precision,
      idempotency_key text,
      UNIQUE (requester, idempotency_key)
    );
    CREATE INDEX IF NOT EXISTS requests_day ON ${S}.requests (requester, action, (substr(created_at, 1, 10)));
    CREATE TABLE IF NOT EXISTS ${S}.refunds_issued (
      request_id text PRIMARY KEY REFERENCES ${S}.requests (id),
      order_id bigint NOT NULL,
      amount double precision NOT NULL CHECK (amount > 0),
      reason text NOT NULL,
      issued_by text NOT NULL,
      approved_by text NOT NULL,
      issued_at text NOT NULL
    );
    CREATE TABLE IF NOT EXISTS ${S}.payment_outbox (
      request_id text PRIMARY KEY REFERENCES ${S}.refunds_issued (request_id),
      order_id bigint NOT NULL,
      amount double precision NOT NULL,
      status text NOT NULL CHECK (status IN ('pending', 'sent', 'dead')),
      attempts integer NOT NULL DEFAULT 0,
      next_attempt_at text NOT NULL,
      lease_until text,
      claimed_by text,
      last_error text,
      provider_ref text,
      created_at text NOT NULL,
      sent_at text
    );
    CREATE INDEX IF NOT EXISTS payment_outbox_due ON ${S}.payment_outbox (status, next_attempt_at);
    CREATE TABLE IF NOT EXISTS ${S}.refund_totals (
      order_id bigint PRIMARY KEY,
      order_amount double precision NOT NULL,
      refunded double precision NOT NULL DEFAULT 0,
      CHECK (refunded <= order_amount + 0.000001)
    );
    CREATE TABLE IF NOT EXISTS ${S}.quota_locks (
      subject text NOT NULL,
      agent text NOT NULL DEFAULT '',
      tool text NOT NULL,
      day text NOT NULL,
      call_limit integer NOT NULL,
      reserved integer NOT NULL DEFAULT 0,
      PRIMARY KEY (subject, agent, tool, day),
      CHECK (reserved <= call_limit)
    );
    CREATE TABLE IF NOT EXISTS ${S}.quota_reservations (
      id text PRIMARY KEY,
      subject text NOT NULL,
      agent text,
      tool text NOT NULL,
      day text NOT NULL,
      expires_at text NOT NULL
    );
    CREATE TABLE IF NOT EXISTS ${S}.request_locks (
      requester text NOT NULL,
      day text NOT NULL,
      PRIMARY KEY (requester, day)
    );
  `;
}

/** Database slots of the fleet (ADR 0014); added to schemas made before it, too. */
function fleetSql(s: string): string {
  const S = q(s);
  return `
    CREATE TABLE IF NOT EXISTS ${S}.fleet_head (id integer PRIMARY KEY CHECK (id = 1));
    INSERT INTO ${S}.fleet_head VALUES (1) ON CONFLICT DO NOTHING;
    CREATE TABLE IF NOT EXISTS ${S}.fleet_slots (
      id text PRIMARY KEY,
      team text,
      priority text NOT NULL CHECK (priority IN ('high', 'low')),
      server_id text NOT NULL,
      agent text,
      acquired_at bigint NOT NULL,
      lease_until bigint NOT NULL
    );
    CREATE TABLE IF NOT EXISTS ${S}.fleet_waiters (
      id text PRIMARY KEY,
      team text,
      priority text NOT NULL CHECK (priority IN ('high', 'low')),
      server_id text NOT NULL,
      agent text,
      enqueued_at bigint NOT NULL,
      lease_until bigint NOT NULL
    );
  `;
}

type Db = Pick<pg.PoolClient, "query">;

/** The NOTIFY channel on which servers sharing `schema` say that slots were freed. */
const fleetChannel = (schema: string) => `gdm_fleet_${schema}`;

function pgFleet(c: Db, s: string): FleetTx {
  const S = q(s);
  return {
    async notify() {
      await c.query("SELECT pg_notify($1, '')", [fleetChannel(s)]);
    },
    async lock() {
      await c.query(`SELECT 1 FROM ${S}.fleet_head WHERE id = 1 FOR UPDATE`);
    },
    async expireSlots(now) {
      return (await c.query(`DELETE FROM ${S}.fleet_slots WHERE lease_until <= $1 RETURNING *`, [now])).rows.map(rowToSlot);
    },
    async expireWaiters(now) {
      await c.query(`DELETE FROM ${S}.fleet_waiters WHERE lease_until <= $1`, [now]);
    },
    async addWaiters(ws) {
      for (const w of ws) {
        await c.query(`INSERT INTO ${S}.fleet_waiters (id, team, priority, server_id, agent, enqueued_at, lease_until) VALUES ($1, $2, $3, $4, $5, $6, $7)`, [
          w.id, w.team, w.priority, w.serverId, w.agent, w.enqueuedAt, w.leaseUntil,
        ]);
      }
    },
    async removeWaiters(ids) {
      if (ids.length) await c.query(`DELETE FROM ${S}.fleet_waiters WHERE id = ANY($1)`, [ids]);
    },
    async refreshWaiters(serverId, leaseUntil) {
      await c.query(`UPDATE ${S}.fleet_waiters SET lease_until = $1 WHERE server_id = $2`, [leaseUntil, serverId]);
    },
    async renewSlots(ids, leaseUntil) {
      if (!ids.length) return [];
      return (await c.query(`UPDATE ${S}.fleet_slots SET lease_until = $1 WHERE id = ANY($2) RETURNING id`, [leaseUntil, ids])).rows.map((r) => String(r.id));
    },
    async removeSlots(ids) {
      if (ids.length) await c.query(`DELETE FROM ${S}.fleet_slots WHERE id = ANY($1)`, [ids]);
    },
    async waiters() {
      return (await c.query(`SELECT * FROM ${S}.fleet_waiters`)).rows.map(rowToWaiter);
    },
    async slots() {
      return (await c.query(`SELECT id, team FROM ${S}.fleet_slots`)).rows.map((r) => ({ id: String(r.id), team: r.team == null ? null : String(r.team) }));
    },
    async addSlots(slots) {
      for (const x of slots) {
        await c.query(`INSERT INTO ${S}.fleet_slots (id, team, priority, server_id, agent, acquired_at, lease_until) VALUES ($1, $2, $3, $4, $5, $6, $7)`, [
          x.id, x.team, x.priority, x.serverId, x.agent, x.acquiredAt, x.leaseUntil,
        ]);
      }
    },
  };
}

function pgTx(c: Db, s: string): Tx {
  const S = q(s);
  const one = async <T>(sql: string, params: unknown[] = []) => (await c.query(sql, params)).rows[0] as T;
  return {
    async lock(key) {
      if (key.kind === "quota") {
        const params = [key.subject, key.agent ?? "", key.tool, key.day];
        await c.query(
          `INSERT INTO ${S}.quota_locks (subject, agent, tool, day, call_limit) VALUES ($1, $2, $3, $4, $5) ON CONFLICT DO NOTHING`,
          [...params, key.callLimit],
        );
        await c.query(`SELECT 1 FROM ${S}.quota_locks WHERE subject = $1 AND agent = $2 AND tool = $3 AND day = $4 FOR UPDATE`, params);
      } else if (key.kind === "requests") {
        await c.query(`INSERT INTO ${S}.request_locks VALUES ($1, $2) ON CONFLICT DO NOTHING`, [key.requester, key.day]);
        await c.query(`SELECT 1 FROM ${S}.request_locks WHERE requester = $1 AND day = $2 FOR UPDATE`, [key.requester, key.day]);
      } else {
        await c.query(`INSERT INTO ${S}.refund_totals (order_id, order_amount) VALUES ($1, $2) ON CONFLICT DO NOTHING`, [key.orderId, key.orderAmount]);
        await c.query(`SELECT 1 FROM ${S}.refund_totals WHERE order_id = $1 FOR UPDATE`, [key.orderId]);
      }
    },

    async usageToday(subject, tool, day, agent, now): Promise<Usage> {
      const byAgent = agent === undefined ? "" : " AND agent = $4";
      const params = [subject, tool, day, ...(agent === undefined ? [] : [agent])];
      const r = await one<{ calls: string; rows: string }>(
        `SELECT count(*) AS calls, coalesce(sum(row_count), 0) AS rows FROM ${S}.audit
         WHERE subject = $1 AND tool = $2 AND day = $3${byAgent} AND decision <> 'busy'`,
        params,
      );
      const held = await one<{ calls: string }>(
        `SELECT count(*) AS calls FROM ${S}.quota_reservations WHERE subject = $1 AND tool = $2 AND day = $3${byAgent} AND expires_at > $${params.length + 1}`,
        [...params, now],
      );
      return { calls: Number(r.calls) + Number(held.calls), rows: Number(r.rows) };
    },

    async reserve(r) {
      await c.query(`INSERT INTO ${S}.quota_reservations VALUES ($1, $2, $3, $4, $5, $6)`, [r.id, r.subject, r.agent ?? null, r.tool, r.day, r.expiresAt]);
      // The backstop: a quota row can never hold more reservations in a day than its limit.
      await c.query(`UPDATE ${S}.quota_locks SET reserved = reserved + 1 WHERE subject = $1 AND agent = $2 AND tool = $3 AND day = $4`, [r.subject, "", r.tool, r.day]);
      if (r.agent !== undefined) {
        await c.query(`UPDATE ${S}.quota_locks SET reserved = reserved + 1 WHERE subject = $1 AND agent = $2 AND tool = $3 AND day = $4`, [r.subject, r.agent, r.tool, r.day]);
      }
    },

    async release(id) {
      await c.query(`DELETE FROM ${S}.quota_reservations WHERE id = $1`, [id]);
    },

    async unreserve(subject, agent, tool, day) {
      for (const a of agent === undefined ? [""] : ["", agent]) {
        await c.query(`UPDATE ${S}.quota_locks SET reserved = reserved - 1 WHERE subject = $1 AND agent = $2 AND tool = $3 AND day = $4 AND reserved > 0`, [subject, a, tool, day]);
      }
    },

    fleet: pgFleet(c, s),

    async requestsToday(requester, action, day) {
      const r = await one<{ n: string; auto_total: number }>(
        `SELECT count(*) AS n, coalesce(sum(CASE WHEN auto_approved THEN amount ELSE 0 END), 0) AS auto_total
         FROM ${S}.requests WHERE requester = $1 AND action = $2 AND substr(created_at, 1, 10) = $3`,
        [requester, action, day],
      );
      return { count: Number(r.n), autoApprovedTotal: Number(r.auto_total) };
    },

    async requestByKey(requester, key) {
      const row = await one<Record<string, unknown> | undefined>(`SELECT * FROM ${S}.requests WHERE requester = $1 AND idempotency_key = $2`, [requester, key]);
      return row ? rowToRequest(row) : undefined;
    },

    async getRequest(id) {
      const row = await one<Record<string, unknown> | undefined>(`SELECT * FROM ${S}.requests WHERE id = $1`, [id]);
      return row ? rowToRequest(row) : undefined;
    },

    async insertRequest(r: ActionRequest) {
      await c.query(
        `INSERT INTO ${S}.requests (id, action, args, args_hash, requester, requester_role, requester_agent, created_at, expires_at, status, approved_by, auto_approved, decided_at, executed_at, amount, idempotency_key)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16)`,
        [
          r.id, r.action, canonical(r.args), r.argsHash, r.requester, r.requesterRole, r.requesterAgent, r.createdAt, r.expiresAt,
          r.status, r.approvedBy, r.autoApproved, r.decidedAt, r.executedAt, r.amount, r.idempotencyKey ?? null,
        ],
      );
    },

    async transition(id: string, from: RequestStatus, to: RequestStatus, fields) {
      const keys = Object.keys(fields);
      const sets = ["status = $1", ...keys.map((k, i) => `${q(k)} = $${i + 2}`)].join(", ");
      const n = keys.length + 2;
      const res = await c.query(`UPDATE ${S}.requests SET ${sets} WHERE id = $${n} AND status = $${n + 1}`, [to, ...Object.values(fields), id, from]);
      return res.rowCount === 1;
    },

    async refundedTotal(orderId) {
      return Number((await one<{ s: number }>(`SELECT coalesce(sum(amount), 0) AS s FROM ${S}.refunds_issued WHERE order_id = $1`, [orderId])).s);
    },

    async recordRefund(r) {
      await c.query(`INSERT INTO ${S}.refunds_issued VALUES ($1, $2, $3, $4, $5, $6, $7)`, [
        r.requestId, r.orderId, r.amount, r.reason, r.issuedBy, r.approvedBy, r.issuedAt,
      ]);
      // The backstop: refund_totals refuses a total above the order's amount.
      await c.query(`UPDATE ${S}.refund_totals SET refunded = refunded + $2 WHERE order_id = $1`, [r.orderId, r.amount]);
    },

    async enqueuePayment(p) {
      await c.query(
        `INSERT INTO ${S}.payment_outbox (request_id, order_id, amount, status, next_attempt_at, created_at) VALUES ($1, $2, $3, 'pending', $4, $4)`,
        [p.requestId, p.orderId, p.amount, p.createdAt],
      );
    },
  };
}

export class PostgresStore implements Store {
  readonly kind = "postgres" as const;
  readonly pool: pg.Pool;
  /** Resolves once the schema exists; every method awaits it. */
  readonly ready: Promise<void>;

  constructor(
    private readonly url: string,
    readonly schema = "gdm_state",
  ) {
    this.pool = new pg.Pool({ connectionString: url, max: 10 });
    // Several servers may start at once: create the schema under an advisory lock.
    // DDL on a schema in use would take table locks that running transactions wait on, so it runs
    // only when the schema is not there yet.
    this.ready = this.inTx(async (c) => {
      await c.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`gdm-state-schema:${schema}`]);
      const made = (await c.query("SELECT to_regclass($1) AS t", [`${q(schema)}.payment_outbox`])).rows[0].t;
      if (!made) await c.query(schemaSql(schema));
      const fleet = (await c.query("SELECT to_regclass($1) AS t", [`${q(schema)}.fleet_slots`])).rows[0].t;
      if (!fleet) await c.query(fleetSql(schema));
    });
  }

  private async inTx<T>(fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
    const c = await this.pool.connect();
    try {
      await c.query("BEGIN");
      const out = await fn(c);
      await c.query("COMMIT");
      return out;
    } catch (e) {
      await c.query("ROLLBACK").catch(() => {});
      throw e;
    } finally {
      c.release();
    }
  }

  async write<T>(fn: (t: Tx) => Promise<T>): Promise<T> {
    await this.ready;
    return this.inTx((c) => fn(pgTx(c, this.schema)));
  }

  async append(fn: (t: Tx) => Promise<AuditInput>): Promise<AuditEntry> {
    await this.ready;
    const S = q(this.schema);
    return this.inTx(async (c) => {
      const e = await fn(pgTx(c, this.schema));
      // Last lock in every transaction: the chain head.
      const head = (await c.query(`SELECT seq, hash FROM ${S}.audit_head WHERE id = 1 FOR UPDATE`)).rows[0] as { seq: string; hash: string };
      const seq = Number(head.seq) + 1;
      const prevHash = head.hash;
      const hash = sha256(prevHash + auditBody({ ...e, seq }));
      await c.query(
        `INSERT INTO ${S}.audit (seq, ts, subject, role, channel, tool, args, decision, reasons, row_count, request_id, trace_id, prev_hash, hash, agent, client_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16)`,
        [
          seq, e.ts, e.subject, e.role, e.channel, e.tool, canonical(e.args ?? null), e.decision, JSON.stringify(e.reasons),
          e.rowCount ?? null, e.requestId ?? null, e.traceId ?? null, prevHash, hash, e.agent ?? null, e.clientId ?? null,
        ],
      );
      await c.query(`UPDATE ${S}.audit_head SET seq = $1, hash = $2 WHERE id = 1`, [seq, hash]);
      return { ...e, seq, prevHash, hash };
    });
  }

  async entries(): Promise<AuditEntry[]> {
    await this.ready;
    return (await this.pool.query(`SELECT * FROM ${q(this.schema)}.audit ORDER BY seq`)).rows.map(rowToEntry);
  }

  async verify() {
    return verifyChain(await this.entries());
  }

  async getRequest(id: string) {
    return this.write((t) => t.getRequest(id));
  }

  async listRequests(status?: RequestStatus): Promise<ActionRequest[]> {
    await this.ready;
    const S = q(this.schema);
    const r = status
      ? await this.pool.query(`SELECT * FROM ${S}.requests WHERE status = $1 ORDER BY created_at`, [status])
      : await this.pool.query(`SELECT * FROM ${S}.requests ORDER BY created_at`);
    return r.rows.map(rowToRequest);
  }

  usageToday(subject: string, tool: string, day: string, agent?: string, now = new Date().toISOString()) {
    return this.write((t) => t.usageToday(subject, tool, day, agent, now));
  }

  refundedTotal(orderId: number) {
    return this.write((t) => t.refundedTotal(orderId));
  }

  async refunds(): Promise<Refund[]> {
    await this.ready;
    return (await this.pool.query(`SELECT * FROM ${q(this.schema)}.refunds_issued ORDER BY issued_at, request_id`)).rows.map(rowToRefund);
  }

  /** SKIP LOCKED: workers on several machines take different payments without waiting on each other. */
  async claimPayments(worker: string, n: number, now: string, leaseUntil: string): Promise<Payment[]> {
    await this.ready;
    const S = q(this.schema);
    const r = await this.pool.query(
      `UPDATE ${S}.payment_outbox SET lease_until = $3, claimed_by = $4, attempts = attempts + 1
       WHERE request_id IN (
         SELECT request_id FROM ${S}.payment_outbox
         WHERE status = 'pending' AND next_attempt_at <= $1 AND (lease_until IS NULL OR lease_until < $1)
         ORDER BY next_attempt_at LIMIT $2 FOR UPDATE SKIP LOCKED)
       RETURNING *`,
      [now, n, leaseUntil, worker],
    );
    return r.rows.map(rowToPayment);
  }

  async paymentSent(requestId: string, providerRef: string, now: string) {
    await this.ready;
    await this.pool.query(
      `UPDATE ${q(this.schema)}.payment_outbox SET status = 'sent', provider_ref = $2, sent_at = $3, lease_until = NULL, last_error = NULL
       WHERE request_id = $1 AND status <> 'sent'`,
      [requestId, providerRef, now],
    );
  }

  async paymentFailed(requestId: string, error: string, nextAttemptAt: string | null) {
    await this.ready;
    await this.pool.query(
      `UPDATE ${q(this.schema)}.payment_outbox SET status = CASE WHEN $2::text IS NULL THEN 'dead' ELSE status END,
       next_attempt_at = coalesce($2, next_attempt_at), lease_until = NULL, last_error = $3 WHERE request_id = $1 AND status = 'pending'`,
      [requestId, nextAttemptAt, error.slice(0, 500)],
    );
  }

  async requeuePayment(requestId: string, now: string) {
    await this.ready;
    const r = await this.pool.query(
      `UPDATE ${q(this.schema)}.payment_outbox SET status = 'pending', next_attempt_at = $2, lease_until = NULL WHERE request_id = $1 AND status = 'dead'`,
      [requestId, now],
    );
    return r.rowCount === 1;
  }

  async payment(requestId: string): Promise<Payment | null> {
    await this.ready;
    const r = await this.pool.query(`SELECT * FROM ${q(this.schema)}.payment_outbox WHERE request_id = $1`, [requestId]);
    return r.rows[0] ? rowToPayment(r.rows[0]) : null;
  }

  async payments(): Promise<Payment[]> {
    await this.ready;
    return (await this.pool.query(`SELECT * FROM ${q(this.schema)}.payment_outbox ORDER BY created_at, request_id`)).rows.map(rowToPayment);
  }

  async onFleetChange(cb: () => void): Promise<() => Promise<void>> {
    await this.ready;
    const c = new pg.Client({ connectionString: this.url });
    c.on("error", () => {}); // a lost listener only means waiters fall back to polling
    await c.connect();
    c.on("notification", () => cb());
    await c.query(`LISTEN ${q(fleetChannel(this.schema))}`);
    return async () => {
      await c.end().catch(() => {});
    };
  }

  async close() {
    await this.ready.catch(() => {});
    await this.pool.end();
  }
}

/**
 * Creates (or resets the password of) the state login: CONNECT and CREATE on the database, so it
 * can make and own its schema; nothing on the data tables. Run with the admin URL.
 */
export async function setupStateRole(adminUrl: string, stateFile: string): Promise<string> {
  const admin = new pg.Client({ connectionString: adminUrl });
  await admin.connect();
  try {
    const password = randomBytes(24).toString("base64url");
    const exists = (await admin.query("SELECT 1 FROM pg_roles WHERE rolname = 'gdm_state'")).rowCount === 1;
    await admin.query(`${exists ? "ALTER" : "CREATE"} ROLE gdm_state LOGIN NOINHERIT PASSWORD '${password}'`);
    const db = (await admin.query("SELECT current_database() AS d")).rows[0].d as string;
    await admin.query(`GRANT CONNECT, CREATE ON DATABASE ${q(db)} TO gdm_state`);
    const url = new URL(adminUrl);
    url.username = "gdm_state";
    url.password = password;
    mkdirSync(dirname(stateFile), { recursive: true });
    writeFileSync(stateFile, JSON.stringify({ url: url.toString() }), { mode: 0o600 });
    return url.toString().replace(password, "***");
  } finally {
    await admin.end();
  }
}

export function readStateUrl(file: string): string {
  if (process.env.GDM_STATE_URL) return process.env.GDM_STATE_URL;
  if (!existsSync(file)) throw new Error(`no Postgres state credentials at ${file}: run \`gdm pg-state-setup\` first`);
  return (JSON.parse(readFileSync(file, "utf8")) as { url: string }).url;
}
