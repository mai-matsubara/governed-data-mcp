/**
 * Calls that arrive at the same time. Every check that reads state and later writes it must hold
 * when several calls run between the read and the write (ADR 0010).
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Engine } from "../src/engine.js";
import { loadDirectory } from "../src/identity.js";
import { PostgresBackend, readGatewayUrl } from "../src/pg.js";
import { loadPolicy, type Principal } from "../src/policy.js";
import { Service, type ServiceResult } from "../src/service.js";
import { State } from "../src/state.js";
import { DATA_DIR, makeEngine, POLICY_PATH, ROOT } from "./helpers.js";

const dir = loadDirectory(join(ROOT, "config", "principals.yaml"), loadPolicy(POLICY_PATH));
const who = (s: string): Principal => dir.get(s)!;
const sam = who("sam@corp.example"); // support agent, EMEA
const fin = who("fin@corp.example"); // approver
const cory = who("cory@vendor.example"); // contractor: 50 queries, 500 rows a day

let svc: Service;
let state: State;
const codes = (r: ServiceResult) => r.reasons.map((x) => x.code);
const count = (rs: ServiceResult[], decision: string) => rs.filter((r) => r.decision === decision).length;

async function emeaOrder(min: number): Promise<{ order_id: number; amount: number }> {
  const rows = await svc.engine.lookup(
    sam,
    "SELECT order_id, amount FROM orders WHERE status = 'completed' AND amount >= $1 ORDER BY order_id LIMIT 1",
    [min],
  );
  return { order_id: Number(rows[0]!.order_id), amount: Number(rows[0]!.amount) };
}

function refundedTotal(orderId: number): number {
  return Number((state.db.prepare("SELECT coalesce(sum(amount), 0) AS s FROM refunds_issued WHERE order_id = ?").get(orderId) as { s: number }).s);
}

beforeEach(async () => {
  const clock = new Date("2026-12-16T10:00:00Z");
  state = new State(":memory:");
  svc = new Service(await makeEngine(), state, { now: () => clock });
});

/**
 * Two approved refunds on one order, executed together. Each fits on its own; both do not.
 * `lookupsTogether` makes the order lookups answer at the same moment, as a database with a
 * connection pool does (Postgres); one DuckDB connection answers them one after the other.
 */
async function twoRefundsTogether(s: Service, st: State, lookupsTogether: boolean) {
  const rows = await s.engine.lookup(
    sam,
    "SELECT order_id, amount FROM orders WHERE status = 'completed' AND amount >= $1 ORDER BY order_id LIMIT 1",
    [500],
  );
  const o = { order_id: Number(rows[0]!.order_id), amount: Number(rows[0]!.amount) };
  const share = Math.round(o.amount * 0.6 * 100) / 100;
  const ids: string[] = [];
  const argsOf: Record<string, unknown>[] = [];
  for (const reason of ["damaged", "late"]) {
    const args = { order_id: o.order_id, amount: share, reason };
    const r = await s.requestAction(sam, "issue_refund", args);
    expect(r.decision).toBe("pending");
    await s.decide(fin, String(r.requestId), "approve");
    ids.push(String(r.requestId));
    argsOf.push(args);
  }
  if (lookupsTogether) {
    const real = s.engine.lookup.bind(s.engine);
    let waiting: (() => void)[] = [];
    s.engine.lookup = async (...a) => {
      const out = await real(...a);
      await new Promise<void>((resolve) => {
        waiting.push(resolve);
        if (waiting.length === 2) waiting.forEach((r) => r());
      });
      return out;
    };
  }
  const results = await Promise.all(ids.map((id, i) => s.executeAction(sam, id, argsOf[i]!)));
  const refunded = Number(
    (st.db.prepare("SELECT coalesce(sum(amount), 0) AS s FROM refunds_issued WHERE order_id = ?").get(o.order_id) as { s: number }).s,
  );
  expect({ refunded: refunded <= o.amount + 1e-9, executed: count(results, "executed") }).toEqual({ refunded: true, executed: 1 });
  expect(results.flatMap(codes)).toEqual(["AMOUNT_EXCEEDS_ORDER"]);
  const denied = st.entries().filter((e) => e.tool === "execute_action" && e.decision === "deny");
  expect(denied.map((e) => e.reasons)).toEqual([["AMOUNT_EXCEEDS_ORDER"]]);
}

describe("refunds executed at the same time", () => {
  it("two approved requests on one order cannot refund more than the order (one DuckDB connection)", async () => {
    await twoRefundsTogether(svc, state, false);
  });

  it("... nor when the database answers both lookups at once", async () => {
    await twoRefundsTogether(svc, state, true);
  });
});

describe("two server processes on one state file", () => {
  it("refunds executed through each of them cannot exceed the order together", async () => {
    // Two State objects are two SQLite connections, as two processes would hold.
    const file = join(mkdtempSync(join(tmpdir(), "gdm-")), "state.db");
    const engine = await makeEngine();
    const clock = () => new Date("2026-12-16T10:00:00Z");
    const [stA, stB] = [new State(file), new State(file)];
    const [a, b] = [new Service(engine, stA, { now: clock }), new Service(engine, stB, { now: clock })];
    const rows = await engine.lookup(sam, "SELECT order_id, amount FROM orders WHERE status = 'completed' AND amount >= 500 ORDER BY order_id LIMIT 1", []);
    const o = { order_id: Number(rows[0]!.order_id), amount: Number(rows[0]!.amount) };
    const share = Math.round(o.amount * 0.6 * 100) / 100;
    const argsOf = ["damaged", "late"].map((reason) => ({ order_id: o.order_id, amount: share, reason }));
    const ids: string[] = [];
    for (const args of argsOf) {
      const id = String((await a.requestAction(sam, "issue_refund", args)).requestId);
      await a.decide(fin, id, "approve");
      ids.push(id);
    }
    const real = engine.lookup.bind(engine);
    const waiting: (() => void)[] = [];
    engine.lookup = async (...x) => {
      const out = await real(...x);
      await new Promise<void>((resolve) => {
        waiting.push(resolve);
        if (waiting.length === 2) waiting.forEach((r) => r());
      });
      return out;
    };
    const results = await Promise.all([a.executeAction(sam, ids[0]!, argsOf[0]!), b.executeAction(sam, ids[1]!, argsOf[1]!)]);
    expect(count(results, "executed")).toBe(1);
    expect(results.flatMap(codes)).toEqual(["AMOUNT_EXCEEDS_ORDER"]);
    expect(
      Number((stA.db.prepare("SELECT coalesce(sum(amount), 0) AS s FROM refunds_issued WHERE order_id = ?").get(o.order_id) as { s: number }).s),
    ).toBeLessThanOrEqual(o.amount);
    expect(stB.verify()).toMatchObject({ ok: true });
    stA.close();
    stB.close();
  });
});

const gatewayFile = join(ROOT, "var", "keys", "pg-gateway.json");
describe.skipIf(!process.env.GDM_PG_URL && !existsSync(gatewayFile))("refunds executed at the same time, Postgres layer 2", () => {
  let backend: PostgresBackend;
  beforeAll(() => {
    backend = new PostgresBackend(readGatewayUrl(gatewayFile));
  });
  afterAll(async () => backend?.close());

  it("two approved requests on one order cannot refund more than the order (connection pool)", async () => {
    const engine = await Engine.create({ policy: loadPolicy(POLICY_PATH), dataDir: DATA_DIR, backend });
    const st = new State(":memory:");
    await twoRefundsTogether(new Service(engine, st, { now: () => new Date("2026-12-16T10:00:00Z") }), st, false);
  });
});

describe("requests made at the same time", () => {
  it("small refunds sent together stop at the daily auto-approved total", async () => {
    const o = await emeaOrder(400);
    const results = await Promise.all(
      [0, 1, 2, 3, 4].map((i) => svc.requestAction(sam, "issue_refund", { order_id: o.order_id, amount: 45, reason: `part ${i}` })),
    );
    // 45 * 3 = 135 <= 150; a 4th auto-approval would reach 180.
    expect(count(results, "approved")).toBe(3);
    expect(count(results, "pending")).toBe(2);
  });

  it("requests sent together stop at the per-day count", async () => {
    const o = await emeaOrder(500);
    for (let i = 0; i < 19; i++) await svc.requestAction(sam, "issue_refund", { order_id: o.order_id, amount: 60, reason: `r${i}` });
    const results = await Promise.all(
      [0, 1, 2, 3].map((i) => svc.requestAction(sam, "issue_refund", { order_id: o.order_id, amount: 60, reason: `c${i}` })),
    );
    expect(count(results, "pending")).toBe(1);
    expect(results.flatMap(codes)).toEqual(["DAILY_LIMIT", "DAILY_LIMIT", "DAILY_LIMIT"]);
  });
});

describe("quotas under concurrent queries", () => {
  it("queries sent together do not pass the daily query count", async () => {
    for (let i = 0; i < 49; i++) await svc.query(cory, "SELECT 1");
    const results = await Promise.all([0, 1, 2, 3, 4].map(() => svc.query(cory, "SELECT 1")));
    expect(count(results, "allow")).toBe(1);
    expect(results.flatMap(codes)).toEqual(Array(4).fill("QUOTA_EXCEEDED"));
    expect(state.usageToday(cory.subject, "query", "2026-12-16").calls).toBeLessThanOrEqual(54);
    const allowed = state.entries().filter((e) => e.tool === "query" && e.decision === "allow").length;
    expect(allowed).toBe(50);
  });

  it("queries sent together do not return more rows than the daily row budget", async () => {
    const results = await Promise.all([0, 1].map(() => svc.query(cory, "SELECT order_id FROM orders LIMIT 400")));
    const rows = results.reduce((n, r) => n + (typeof r.rowCount === "number" ? r.rowCount : 0), 0);
    expect(rows).toBeLessThanOrEqual(500);
    expect(state.usageToday(cory.subject, "query", "2026-12-16").rows).toBe(rows);
    // The first query holds the whole budget while it runs; the second is told why.
    expect(results.map((r) => r.decision).sort()).toEqual(["allow", "deny"]);
    expect(results.flatMap(codes)).toEqual(["QUOTA_EXCEEDED"]);
  });
});

describe("quota reservations", () => {
  it("a query that fails still settles its reservation into one audit entry", async () => {
    const real = svc.engine.query.bind(svc.engine);
    svc.engine.query = async () => {
      throw new Error("connection lost");
    };
    const r = await svc.query(cory, "SELECT 1");
    expect(r.decision).toBe("error");
    svc.engine.query = real;
    expect(state.db.prepare("SELECT count(*) AS n FROM quota_reservations").get()).toEqual({ n: 0 });
    expect(state.usageToday(cory.subject, "query", "2026-12-16")).toEqual({ calls: 1, rows: 0 });
  });

  it("a reservation left by a process that died stops counting when it expires", () => {
    state.reserve(
      { id: "Q-dead", subject: cory.subject, tool: "query", day: "2026-12-16", expiresAt: "2026-12-16T10:10:00.000Z" },
      () => 500,
    );
    expect(state.usageToday(cory.subject, "query", "2026-12-16", undefined, "2026-12-16T10:05:00.000Z")).toEqual({ calls: 1, rows: 500 });
    expect(state.usageToday(cory.subject, "query", "2026-12-16", undefined, "2026-12-16T10:11:00.000Z")).toEqual({ calls: 0, rows: 0 });
  });
});

describe("idempotency keys on request_action", () => {
  it("a retry with the same key returns the first request, also when sent together", async () => {
    const o = await emeaOrder(500);
    const args = { order_id: o.order_id, amount: 300, reason: "damaged" };
    const first = await svc.requestAction(sam, "issue_refund", args, "ticket-4411");
    const again = await svc.requestAction(sam, "issue_refund", args, "ticket-4411");
    expect(again).toMatchObject({ decision: "pending", requestId: first.requestId, replayed: true });
    const together = await Promise.all([0, 1, 2].map(() => svc.requestAction(sam, "issue_refund", { ...args, reason: "late" }, "ticket-4412")));
    expect(new Set(together.map((r) => r.requestId)).size).toBe(1);
    expect(state.listRequests("pending")).toHaveLength(2);
  });

  it("the same key with different arguments is refused", async () => {
    const o = await emeaOrder(500);
    await svc.requestAction(sam, "issue_refund", { order_id: o.order_id, amount: 300, reason: "damaged" }, "k1");
    const r = await svc.requestAction(sam, "issue_refund", { order_id: o.order_id, amount: 310, reason: "damaged" }, "k1");
    expect(codes(r)).toEqual(["IDEMPOTENCY_KEY_REUSED"]);
    expect(state.listRequests()).toHaveLength(1);
  });

  it("keys belong to one person: another person's key creates their own request", async () => {
    const o = await emeaOrder(500);
    const a = await svc.requestAction(sam, "issue_refund", { order_id: o.order_id, amount: 300, reason: "x" }, "shared");
    const sky = who("sky@corp.example");
    const r = await svc.requestAction(sky, "issue_refund", { order_id: o.order_id, amount: 300, reason: "x" }, "shared");
    expect(codes(r)).toEqual(["ORDER_NOT_VISIBLE"]); // sky's own checks run; sam's request is not returned
    expect(r.requestId).toBeUndefined();
    expect(a.decision).toBe("pending");
  });
});

describe("when the audit log cannot be written", () => {
  function breakAudit() {
    const db = state.db;
    db.exec(`CREATE TRIGGER audit_full BEFORE INSERT ON audit BEGIN SELECT RAISE(ABORT, 'disk full'); END`);
    return () => db.exec("DROP TRIGGER audit_full");
  }

  it("a query fails without returning rows", async () => {
    const restore = breakAudit();
    await expect(svc.query(cory, "SELECT order_id FROM orders LIMIT 3")).rejects.toThrow(/disk full/);
    restore();
    // Its reservation was not settled, so it keeps counting until it expires: the quota errs on
    // the side of refusing.
    expect(state.usageToday(cory.subject, "query", "2026-12-16", undefined, "2026-12-16T10:00:00Z")).toEqual({ calls: 1, rows: 500 });
  });

  it("no request is created, approved or executed without its audit entry", async () => {
    const o = await emeaOrder(500);
    const args = { order_id: o.order_id, amount: 300, reason: "damaged" };
    let restore = breakAudit();
    await expect(svc.requestAction(sam, "issue_refund", args)).rejects.toThrow(/disk full/);
    restore();
    expect(state.listRequests()).toHaveLength(0);

    const id = String((await svc.requestAction(sam, "issue_refund", args)).requestId);
    restore = breakAudit();
    await expect(svc.decide(fin, id, "approve")).rejects.toThrow(/disk full/);
    restore();
    expect(state.getRequest(id)?.status).toBe("pending");

    await svc.decide(fin, id, "approve");
    restore = breakAudit();
    await expect(svc.executeAction(sam, id, args)).rejects.toThrow(/disk full/);
    restore();
    expect(state.getRequest(id)?.status).toBe("approved");
    expect(refundedTotal(o.order_id)).toBe(0);

    expect((await svc.executeAction(sam, id, args)).decision).toBe("executed");
    expect(state.verify()).toMatchObject({ ok: true });
  });
});
