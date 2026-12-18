/**
 * Three server processes for the same people, with calls sent to all of them at once (ADR 0011).
 *
 *   - separate state per server (each its own SQLite file, as replicas on separate machines would
 *     have without shared state): every limit holds per server, so N servers allow N times as much.
 *     This checks the premise for sharing state; it is expected to break.
 *   - one SQLite file shared by all three (one machine): the file lock serializes them.
 *   - shared Postgres (when `gdm pg-state-setup` was run): what replicas on separate machines use.
 */
import { randomBytes } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PostgresStore, readStateUrl } from "../src/pgstate.js";
import { requireData } from "./helpers.js";
import { startServer, type Server } from "./fleet.js";
import { pgStateAvailable, STATE_FILE } from "./stores.js";

const N = 3;

interface Fleet {
  name: string;
  /** Whether the limits are expected to hold across servers. */
  shared: boolean;
  env(dir: string, i: number, who: string): Record<string, string>;
}

const fleets: Fleet[] = [
  { name: "separate SQLite file per server", shared: false, env: (dir, i, who) => ({ GDM_STATE: join(dir, `state-${who}-${i}.db`) }) },
  { name: "one SQLite file for all servers", shared: true, env: (dir) => ({ GDM_STATE: join(dir, "state.db") }) },
  ...(pgStateAvailable
    ? [{ name: "shared Postgres", shared: true, env: (dir: string) => ({ GDM_STATE_STORE: "postgres", GDM_STATE_SCHEMA: `gdm_t_${dir.slice(-6).toLowerCase().replace(/[^a-z0-9]/g, "x")}` }) }]
    : []),
];

beforeAll(() => {
  requireData(); // dist/ is built once by test/global-setup.ts
});

const count = (rs: Record<string, any>[], d: string) => rs.filter((r) => r.decision === d).length;

async function order(s: Server, min: number, offset: number) {
  const r = await s.call("query", {
    sql: `SELECT order_id, amount FROM orders WHERE status = 'completed' AND amount >= ${min} ORDER BY order_id LIMIT 1 OFFSET ${offset}`,
  });
  return { order_id: Number(r.rows[0].order_id), amount: Number(r.rows[0].amount) };
}

describe.each(fleets)(`${N} servers, $name`, (fleet) => {
  let dir: string;
  let sam: Server[] = [];
  let cory: Server[] = [];
  /** Expected under shared state, or N times it when every server counts on its own. */
  const perFleet = (n: number) => (fleet.shared ? n : n * N);

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), `gdm-fleet-${randomBytes(3).toString("hex")}-`));
    sam = await Promise.all([...Array(N).keys()].map((i) => startServer(i, "sam@corp.example", fleet.env(dir, i, "sam"))));
    cory = await Promise.all([...Array(N).keys()].map((i) => startServer(i, "cory@vendor.example", fleet.env(dir, i, "cory"))));
  }, 60_000);

  afterAll(async () => {
    await Promise.all([...sam, ...cory].map((s) => s.close()));
    const schema = sam[0]?.env.GDM_STATE_SCHEMA;
    if (schema) {
      const s = new PostgresStore(readStateUrl(STATE_FILE), schema);
      await s.write(async () => {});
      await s.pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      await s.close();
    }
  });

  it("approved refunds on one order, executed through different servers, stay within the order", async () => {
    const o = await order(sam[0]!, 500, 0); // no refund on this order yet
    const share = Math.round(o.amount * 0.6 * 100) / 100;
    const reqs = await Promise.all(
      sam.map(async (s) => {
        const args = { order_id: o.order_id, amount: share, reason: `via server ${s.index}` };
        const r = await s.call("request_action", { action: "issue_refund", args });
        await s.cli("approve", r.requestId, "--as", "fin@corp.example");
        return { s, id: r.requestId as string, args };
      }),
    );
    const results = await Promise.all(reqs.map(({ s, id, args }) => s.call("execute_action", { request_id: id, args })));
    expect(count(results, "executed")).toBe(perFleet(1));
  }, 60_000);

  it("small refund requests through different servers stop at the daily auto-approved total", async () => {
    const o = await order(sam[0]!, 400, 1);
    const results = await Promise.all(
      [...Array(3 * N).keys()].map((i) =>
        sam[i % N]!.call("request_action", { action: "issue_refund", args: { order_id: o.order_id, amount: 45, reason: `part ${i}` } }),
      ),
    );
    expect(count(results, "approved")).toBe(perFleet(3)); // 3 x 45 = 135 <= 150 per day
  }, 60_000);

  it("the same idempotency key sent to every server makes one request", async () => {
    const o = await order(sam[0]!, 500, 2);
    const args = { order_id: o.order_id, amount: 300, reason: "damaged" };
    const results = await Promise.all(sam.map((s) => s.call("request_action", { action: "issue_refund", args, idempotency_key: "ticket-9001" })));
    expect(new Set(results.map((r) => r.requestId)).size).toBe(perFleet(1));
  }, 60_000);

  it("queries through different servers stop at the daily query count", async () => {
    // 50 a day. Each server first uses 16, then all of them send two more at once.
    for (let i = 0; i < 16 * N; i++) await cory[i % N]!.call("query", { sql: "SELECT 1" });
    const results = await Promise.all([...cory, ...cory].map((s) => s.call("query", { sql: "SELECT 1" })));
    expect(count(results, "allow")).toBe(fleet.shared ? 50 - 16 * N : 2 * N);
  }, 60_000);

  if (fleet.shared) {
    it("all servers wrote one intact audit chain", async () => {
      expect(await sam[0]!.cli("audit", "verify")).toMatch(/intact: \d+ entries/);
    }, 30_000);
  }
});
