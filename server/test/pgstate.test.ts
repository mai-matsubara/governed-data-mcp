/**
 * The Postgres state store on its own (ADR 0011): locks on rows that do not exist yet, the
 * constraints behind the checks, and one audit chain under many writers.
 */
import pg from "pg";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { PostgresStore, readStateUrl } from "../src/pgstate.js";
import type { LockKey } from "../src/store.js";
import { breakAudit, dispose, makeStore, openReservations, pgStateAvailable, STATE_FILE } from "./stores.js";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe.skipIf(!pgStateAvailable)("Postgres state store", () => {
  let store: PostgresStore;
  beforeEach(() => {
    store = makeStore("postgres") as PostgresStore;
  });
  afterEach(async () => dispose(store));

  const S = () => `"${store.schema}"`;

  /** Two transactions take the same lock; the second must wait until the first commits. */
  async function secondWaits(key: LockKey): Promise<string[]> {
    const steps: string[] = [];
    let open!: () => void;
    const gate = new Promise<void>((r) => (open = r));
    const first = store.write(async (t) => {
      await t.lock(key);
      steps.push("first locked");
      await gate;
      steps.push("first commits");
    });
    await sleep(100);
    const second = store.write(async (t) => {
      await t.lock(key);
      steps.push("second locked");
    });
    await sleep(200);
    steps.push("first released");
    open();
    await Promise.all([first, second]);
    return steps;
  }

  const serialized = ["first locked", "first released", "first commits", "second locked"];

  it("a lock on an order with no refund yet still makes the second transaction wait", async () => {
    expect(await secondWaits({ kind: "order", orderId: 4242, orderAmount: 100 })).toEqual(serialized);
  });

  it("... and on the first quota row and the first request of the day", async () => {
    expect(await secondWaits({ kind: "quota", subject: "cory@vendor.example", tool: "query", day: "2026-12-16", callLimit: 50 })).toEqual(serialized);
    expect(await secondWaits({ kind: "requests", requester: "sam@corp.example", day: "2026-12-16" })).toEqual(serialized);
  });

  it("why the row is inserted first: SELECT ... FOR UPDATE on a missing row locks nothing", async () => {
    await store.write(async () => {}); // schema ready
    const url = readStateUrl(STATE_FILE);
    const [a, b] = [new pg.Client({ connectionString: url }), new pg.Client({ connectionString: url })];
    await Promise.all([a.connect(), b.connect()]);
    try {
      await a.query("BEGIN");
      await b.query("BEGIN");
      await a.query(`SELECT 1 FROM ${S()}.refund_totals WHERE order_id = 7 FOR UPDATE`);
      // b is not blocked: both would go on to read "nothing refunded yet".
      const r = await Promise.race([b.query(`SELECT 1 FROM ${S()}.refund_totals WHERE order_id = 7 FOR UPDATE`).then(() => "not blocked"), sleep(500).then(() => "blocked")]);
      expect(r).toBe("not blocked");
    } finally {
      await a.query("ROLLBACK");
      await b.query("ROLLBACK");
      await Promise.all([a.end(), b.end()]);
    }
  });

  it("constraints refuse what the checks should have stopped", async () => {
    await store.write(async () => {});
    const p = store.pool;
    await p.query(`INSERT INTO ${S()}.refund_totals (order_id, order_amount, refunded) VALUES (1, 100, 90)`);
    await expect(p.query(`UPDATE ${S()}.refund_totals SET refunded = refunded + 20 WHERE order_id = 1`)).rejects.toThrow(/check constraint/);
    await p.query(`INSERT INTO ${S()}.quota_locks (subject, tool, day, call_limit, reserved) VALUES ('x', 'query', '2026-12-16', 2, 2)`);
    await expect(p.query(`UPDATE ${S()}.quota_locks SET reserved = reserved + 1`)).rejects.toThrow(/check constraint/);
    const req = `INSERT INTO ${S()}.requests (id, action, args, args_hash, requester, requester_role, created_at, expires_at, status, idempotency_key)
                 VALUES ($1, 'issue_refund', '{}', 'h', 'sam', 'support_agent', 't', 't', 'pending', 'k')`;
    await p.query(req, ["R-1"]);
    await expect(p.query(req, ["R-2"])).rejects.toThrow(/duplicate key/);
  });

  it("many writers make one chain: no two entries share a previous hash", async () => {
    // Writers on several pools, as several servers would hold.
    const others = [0, 1].map(() => new PostgresStore(readStateUrl(STATE_FILE), store.schema));
    const writers = [store, ...others];
    await Promise.all(
      [...Array(150).keys()].map((i) =>
        writers[i % writers.length]!.append(async () => ({
          ts: "2026-12-16T10:00:00.000Z", subject: `s${i}`, role: "analyst", channel: "mcp", tool: "query", args: { i }, decision: "allow", reasons: [],
        })),
      ),
    );
    await Promise.all(others.map((o) => o.close()));
    expect(await store.verify()).toEqual({ ok: true, count: 150 });
    const forks = await store.pool.query(`SELECT prev_hash FROM ${S()}.audit GROUP BY prev_hash HAVING count(*) > 1`);
    expect(forks.rowCount).toBe(0);
  });

  it("the state login reads none of the data tables", async () => {
    await expect(store.pool.query("SELECT count(*) FROM public.customers")).rejects.toThrow(/permission denied/);
  });

  it("test helpers that query the schema directly wait until the store has made it", async () => {
    // Called right after the constructor, before any store call: the schema is still being made.
    const restore = await breakAudit(store);
    await restore();
    expect(await openReservations(store)).toBe(0);
  });
});
