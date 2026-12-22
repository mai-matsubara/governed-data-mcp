/**
 * Fleet admission (ADR 0014): at most 10 queries on the database at once across every server that
 * shares the state, at most 4 / 3 / 3 per team, two priorities with aging.
 *
 * The database is a DelayBackend (each query takes DELAY_MS) shared by every server, so the peak
 * number of queries running at once can be read off it. Without admission (the code before ADR
 * 0014) all 60 calls of a burst run at once; with it the caps hold. One server (SQLite or Postgres
 * state), and three servers in this process sharing Postgres state (when `gdm pg-state-setup` was
 * run). Several server processes are in fleet-processes.test.ts.
 */
import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { Admission, rank, type FleetEvent } from "../src/admission.js";
import { Engine } from "../src/engine.js";
import { PostgresStore } from "../src/pgstate.js";
import { readFileSync } from "node:fs";
import { parse as parseYaml } from "yaml";
import { loadPolicy, PolicySchema, type Policy, type Principal } from "../src/policy.js";
import { Service, type ServiceResult } from "../src/service.js";
import type { Store, Waiter } from "../src/store.js";
import { DelayBackend } from "./delay-backend.js";
import { DATA_DIR, POLICY_PATH, requireData } from "./helpers.js";
import { dispose, makeStore, storeKinds } from "./stores.js";

const GLOBAL_CAP = 10;
const TEAM_CAPS: Record<string, number> = { finance: 4, analytics: 3, support: 3 };
const TEAMS = Object.keys(TEAM_CAPS);
const AGENTS_PER_TEAM = 3;
const CALLS_PER_TEAM = 20;
const DELAY_MS = 100;
const SERVERS = 3;

/** Registered agents, three per team, each a copy of analytics-agent with its team set. */
function fleetPolicy(): Policy {
  const policy = loadPolicy(POLICY_PATH);
  expect(policy.fleet?.database.max_concurrent_queries).toBe(GLOBAL_CAP);
  const base = policy.agents["analytics-agent"]!;
  for (const team of TEAMS) {
    for (let j = 0; j < AGENTS_PER_TEAM; j++) policy.agents[`${team}-bot-${j}`] = { ...structuredClone(base), team };
  }
  return policy;
}

/**
 * The burst's policy: policy.yaml's caps, and a wait long enough for every call. The burst needs about
 * 700 ms of database time per team, but passing a freed slot to another server takes a tick and a
 * wake-up, which on a loaded machine adds up to more than policy.yaml's 2 s; these tests are about the
 * caps and every call getting in, not about how long that takes. Giving up after the wait is tested below.
 */
function burstPolicy(): Policy {
  const policy = fleetPolicy();
  policy.fleet!.database.max_wait_ms = 30_000;
  return policy;
}

const teamOf = (p: Principal) => p.agent!.split("-bot-")[0]!;

/** One call per person: CALLS_PER_TEAM people per team, each through one of the team's agents. */
const callers: Principal[] = TEAMS.flatMap((team) =>
  [...Array(CALLS_PER_TEAM).keys()].map((i) => ({
    subject: `${team}-user-${i}@corp.example`,
    role: "analyst",
    attributes: {},
    agent: `${team}-bot-${i % AGENTS_PER_TEAM}`,
  })),
);

interface Burst {
  results: ServiceResult[];
  peak: number;
  teamPeak: Record<string, number>;
}

/** All callers send one query at once, spread round-robin over the servers. */
async function burst(services: Service[], db: DelayBackend, prepare = () => {}): Promise<Burst> {
  db.reset();
  prepare();
  const results = await Promise.all(callers.map((p, i) => services[i % services.length]!.query(p, "SELECT 1 AS x")));
  return { results, peak: db.peak, teamPeak: Object.fromEntries(db.teamPeak) };
}

function report(label: string, b: Burst) {
  const allowed = b.results.filter((r) => r.decision === "allow").length;
  // Written to stderr directly: vitest does not show console output from beforeAll here.
  process.stderr.write(`[fleet] ${label}: ${callers.length} calls, ${allowed} allowed, peak in flight ${b.peak}, per team ${JSON.stringify(b.teamPeak)}\n`);
}

interface Setup {
  name: string;
  make(schema: string): Store[];
}

const setups: Setup[] = [
  ...storeKinds.map((kind) => ({ name: `1 server, ${kind}`, make: (schema: string) => [makeStore(kind, schema)] })),
  // Several servers on one SQLite file need several processes: within one process, a second
  // connection's BEGIN IMMEDIATE blocks the event loop the first one needs to commit. That case is
  // in fleet-processes.test.ts.
  ...(storeKinds.includes("postgres")
    ? [
        {
          name: `${SERVERS} servers, shared Postgres`,
          make: (schema: string) => [...Array(SERVERS).keys()].map(() => makeStore("postgres", schema)),
        },
      ]
    : []),
];

beforeAll(() => {
  requireData();
});

async function closeStores(stores: Store[]) {
  // Shared stores: drop the schema once, close the rest.
  if (stores[0]) await dispose(stores[0]);
  for (const s of stores.slice(1)) {
    if (s instanceof PostgresStore) await s.ready.catch(() => {});
    await s.close();
  }
}

describe.each(setups)("fleet admission: $name", (setup) => {
  const db = new DelayBackend(DELAY_MS, teamOf);
  let stores: Store[] = [];
  let services: Service[] = [];
  let without: Service[] = [];
  let events: FleetEvent[] = [];
  let first: Burst;
  let usedAfterFirst = -1;

  beforeAll(async () => {
    stores = setup.make(`gdm_t_${randomBytes(5).toString("hex")}`);
    // One engine per server, all in front of the same database.
    const engines = await Promise.all(stores.map(() => Engine.create({ policy: burstPolicy(), dataDir: DATA_DIR, backend: db })));
    const policy = engines[0]!.policy;
    services = engines.map(
      (e, i) =>
        new Service(e, stores[i]!, {
          admission: new Admission(stores[i]!, policy.fleet!.database, {
            serverId: `test-${i}`,
            runId: "test",
            queryTimeoutMs: e.queryTimeoutMs,
            events: { write: (x) => void events.push(x), close: async () => {} },
          }),
        }),
    );
    without = engines.map((e, i) => new Service(e, stores[i]!, { admission: false }));
    first = await burst(services, db);
    // Each call's "finished" event is written after its answer, once its slot is freed: wait for all.
    await vi.waitFor(() => expect(events.filter((e) => e.event === "finished").length).toBeGreaterThanOrEqual(callers.length), { timeout: 10_000, interval: 20 });
    report(`${setup.name}, admission`, first);
    usedAfterFirst = (await stores[0]!.usageToday(callers[0]!.subject, "query", new Date().toISOString().slice(0, 10))).calls;
  }, 60_000);

  afterAll(async () => {
    await Promise.all(services.map((s) => s.admission?.close()));
    await closeStores(stores);
  });

  it("without admission (as before ADR 0014) the burst runs far past every cap", async () => {
    // The queries wait for each other: on a loaded machine the first ones would otherwise be done before
    // the last ones arrive. With a cap they would never all get in, and the peak would stay at the cap.
    const b = await burst(without, db, () => db.holdUntilStarted(callers.length, 10_000));
    report(`${setup.name}, no admission`, b);
    expect(b.peak).toBe(callers.length);
    for (const team of TEAMS) expect(b.teamPeak[team]).toBe(CALLS_PER_TEAM);
  }, 30_000);

  it(`with admission at most ${GLOBAL_CAP} queries run on the database at once`, () => {
    expect(first.peak).toBeLessThanOrEqual(GLOBAL_CAP);
  });

  it("and the slots are used: admission hands out (nearly) all of them at once", () => {
    // Counted from the slots admission held (its event log), not from the database: on a loaded
    // machine a held slot can sit idle between servers' ticks, so the database peak may stay lower.
    const admitted = events.filter((e) => e.event === "admitted" && e.run_id === "test");
    expect(Math.max(...admitted.map((e) => e.in_flight!))).toBeGreaterThanOrEqual(GLOBAL_CAP - 1);
  });

  it(`no team has more than its cap (${JSON.stringify(TEAM_CAPS)}) running at once`, () => {
    for (const team of TEAMS) expect(first.teamPeak[team] ?? 0).toBeLessThanOrEqual(TEAM_CAPS[team]!);
  });

  it("every call of the burst is admitted within the wait, and is charged one daily query", async () => {
    expect(first.results.map((r) => r.decision)).toEqual(callers.map(() => "allow"));
    expect(usedAfterFirst).toBe(1);
  });

  it("the event log has one requested, admitted, started and finished per call, and nothing personal", () => {
    const of = (t: string) => events.filter((e) => e.event === t && e.run_id === "test");
    for (const t of ["requested", "admitted", "started", "finished"]) expect(of(t).length).toBeGreaterThanOrEqual(callers.length);
    const text = JSON.stringify(events);
    expect(text).not.toMatch(/@corp\.example|SELECT/);
    expect(Math.max(...of("admitted").map((e) => e.in_flight!))).toBeLessThanOrEqual(GLOBAL_CAP);
    expect(events.every((e) => e.v === 1 && e.server_id.startsWith("test-"))).toBe(true);
  });
});

describe.each(storeKinds)("admission details (%s)", (kind) => {
  let store: Store;
  let engine: Engine;
  const policy = () => {
    const p = fleetPolicy();
    p.fleet!.database = { ...p.fleet!.database, max_concurrent_queries: 1, max_wait_ms: 300, teams: { finance: { max_concurrent_queries: 1 }, analytics: { max_concurrent_queries: 1 }, support: { max_concurrent_queries: 1 } } };
    return p;
  };
  const ana = (i: number, team = "analytics"): Principal => ({ subject: `u${i}@corp.example`, role: "analyst", attributes: {}, agent: `${team}-bot-0` });

  beforeAll(async () => {
    store = makeStore(kind);
    engine = await Engine.create({ policy: policy(), dataDir: DATA_DIR, backend: new DelayBackend(600, teamOf) });
  });
  afterAll(async () => dispose(store));

  it("a call that finds no slot in time is busy, retryable, and not charged to the daily quota", async () => {
    const svc = new Service(engine, store);
    const rs = await Promise.all([svc.query(ana(1), "SELECT 1 AS x"), svc.query(ana(2), "SELECT 1 AS x")]);
    // Which of the two gets the one slot is not fixed; one does, the other waits 300 ms and gives up.
    expect(rs.map((r) => r.decision).sort()).toEqual(["allow", "busy"]);
    expect(rs.some((r) => "request_id" in r)).toBe(false); // only in benchmark mode
    const i = rs.findIndex((r) => r.decision === "busy");
    const b = rs[i]!;
    const who = `u${i + 1}@corp.example`;
    expect(b).toMatchObject({ decision: "busy", retryable: true, reasons: [{ code: "FLEET_BUSY" }] });
    expect(b.retryAfterMs).toBeGreaterThanOrEqual(500);
    expect(b.retryAfterMs).toBeLessThanOrEqual(1500);
    const day = new Date().toISOString().slice(0, 10);
    expect((await store.usageToday(who, "query", day)).calls).toBe(0);
    const audit = (await store.entries()).filter((e) => e.subject === who);
    expect(audit.map((e) => [e.decision, e.reasons])).toEqual([["busy", ["FLEET_BUSY"]]]);
    // A policy denial never waits and still counts.
    const denied = await svc.query(ana(3), "SELECT email FROM customers");
    expect(denied.decision).toBe("deny");
    expect((await store.usageToday("u3@corp.example", "query", day)).calls).toBe(1);
    await svc.admission!.close();
  });

  it("a slot whose server stopped renewing it is reclaimed and logged", async () => {
    const events: FleetEvent[] = [];
    const now = Date.now();
    await store.write((t) => t.fleet.addSlots([{ id: "Q-dead", team: "analytics", priority: "low", serverId: "gone", agent: "analytics-bot-0", acquiredAt: now - 20_000, leaseUntil: now - 1 }]));
    const adm = new Admission(store, policy().fleet!.database, { serverId: "s1", queryTimeoutMs: 5000, events: { write: (e) => void events.push(e), close: async () => {} } });
    const svc = new Service(engine, store, { admission: adm });
    expect((await svc.query(ana(4), "SELECT 1 AS x")).decision).toBe("allow");
    expect(events.find((e) => e.event === "slot_reclaimed")).toMatchObject({ request_id: "Q-dead", server_id: "gone", reason_code: "LEASE_EXPIRED" });
    await adm.close();
  });

  it("in benchmark mode every query result, busy ones too, carries the request_id of its events", async () => {
    const events: FleetEvent[] = [];
    const adm = new Admission(store, policy().fleet!.database, { serverId: "s1", queryTimeoutMs: 5000, events: { write: (e) => void events.push(e), close: async () => {} } });
    const svc = new Service(engine, store, { admission: adm, revealQueryId: true });
    const rs = await Promise.all([svc.query(ana(5), "SELECT 1 AS x"), svc.query(ana(6), "SELECT 1 AS x")]);
    expect(rs.map((r) => r.decision).sort()).toEqual(["allow", "busy"]);
    for (const r of rs) expect(r.request_id).toMatch(/^Q-[0-9a-f]{12}$/);
    // "finished" is written once the slot is freed, in a tick after the answer (ADR 0014): wait for it.
    await vi.waitFor(() => {
      for (const r of rs) {
        const own = events.filter((e) => e.request_id === r.request_id).map((e) => e.event);
        expect(own).toContain(r.decision === "allow" ? "finished" : "timed_out");
      }
    }, { timeout: 5000, interval: 20 });
    await adm.close();
  });

  it("a waiter whose row expired while its server was stalled is registered again and still gets a slot", async () => {
    // A server whose ticks stall for longer than the waiter lease (1 s): waiting for the SQLite lock blocks the
    // whole process, and so can a slow machine. Meanwhile another server removes the waiter's row as expired.
    const f = { ...policy().fleet!.database, max_wait_ms: 4000 };
    const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
    let stallUntil = 0;
    const stalled = new Proxy(store, {
      get: (t, k) => {
        if (k === "write") {
          return async (fn: Parameters<Store["write"]>[0]) => {
            const w = stallUntil - Date.now();
            if (w > 0) await sleep(w);
            return t.write(fn);
          };
        }
        const v = (t as any)[k];
        return typeof v === "function" ? v.bind(t) : v;
      },
    });
    const a = new Admission(stalled, f, { serverId: "a", queryTimeoutMs: 1000 });
    const b = new Admission(store, f, { serverId: "b", queryTimeoutMs: 1000 });
    const ticket = (id: string) => ({ requestId: id, agent: "analytics-bot-0", team: "analytics", priority: "low" as const });
    const holding = b.run(ticket("Q-hold"), () => sleep(1200));
    await sleep(50);
    const waiting = a.run(ticket("Q-wait"), async () => "ran");
    await sleep(100); // its waiter row is in the shared state
    stallUntil = Date.now() + 1400; // past the waiter lease, and past b freeing the slot
    await holding;
    expect(await waiting).toBe("ran");
    await Promise.all([a.close(), b.close()]);
  });

  it("close() waits for every tick, also one chained while another ran: none touches the state after it", async () => {
    const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
    let closedAt = 0;
    let lateWrites = 0;
    let open = 0; // state transactions under way
    const slow = new Proxy(store, {
      get: (t, k) => {
        if (k === "write") {
          return async (fn: Parameters<Store["write"]>[0]) => {
            if (closedAt) lateWrites++;
            open++;
            try {
              await sleep(50);
              return await t.write(fn);
            } finally {
              open--;
            }
          };
        }
        const v = (t as any)[k];
        return typeof v === "function" ? v.bind(t) : v;
      },
    });
    const f = { ...policy().fleet!.database, max_concurrent_queries: 3, teams: { finance: { max_concurrent_queries: 3 }, analytics: { max_concurrent_queries: 3 }, support: { max_concurrent_queries: 3 } } };
    const adm = new Admission(slow, f, { serverId: "c", queryTimeoutMs: 1000 });
    const ticket = (id: string) => ({ requestId: id, agent: "analytics-bot-0", team: "analytics", priority: "low" as const });
    // Three calls end one after another, so their releases queue ticks behind each other.
    await Promise.all([1, 2, 3].map((i) => adm.run(ticket(`Q-close-${i}`), () => sleep(i * 20))));
    await adm.close();
    closedAt = Date.now();
    expect(open).toBe(0);
    await sleep(300);
    expect(lateWrites).toBe(0);
    expect((await store.write((tx) => tx.fleet.slots())).filter((x) => x.id.startsWith("Q-close-"))).toEqual([]);
  });

  it("the lease must outlive the query timeout", () => {
    const f = { ...policy().fleet!.database, lease_ms: 5000 };
    expect(() => new Admission(store, f, { queryTimeoutMs: 5000 })).toThrow(/lease_ms/);
  });
});

describe("ranking", () => {
  const w = (id: string, team: string | null, priority: "high" | "low", enqueuedAt: number): Waiter => ({ id, team, priority, serverId: "s", agent: null, enqueuedAt, leaseUntil: 1e15 });
  const caps = { global: 2, teams: { a: 1, b: 2 } };

  it("high before low, first in first out within a level", () => {
    const r = rank([w("l1", "b", "low", 0), w("h1", "b", "high", 5), w("l2", "b", "low", 1)], [], caps, 10, 1000);
    expect([...r.granted]).toEqual(["h1", "l1"]);
    expect(r.blocked.get("l2")).toBe("FLEET_BUSY");
  });

  it("a low call that has waited long enough ranks as high, by when it came", () => {
    const r = rank([w("h1", "b", "high", 1500), w("l1", "b", "low", 0)], [{ team: "b" }], caps, 1600, 1000);
    expect([...r.granted]).toEqual(["l1"]);
  });

  it("a full team does not block other teams", () => {
    const r = rank([w("a1", "a", "high", 0), w("b1", "b", "low", 1)], [{ team: "a" }], caps, 10, 1000);
    expect(r.blocked.get("a1")).toBe("TEAM_BUSY");
    expect([...r.granted]).toEqual(["b1"]);
  });

  it("calls without a team count toward the fleet cap only", () => {
    const r = rank([w("n1", null, "low", 0), w("n2", null, "low", 1)], [{ team: "a" }], caps, 10, 1000);
    expect([...r.granted]).toEqual(["n1"]);
  });
});

describe("policy", () => {
  const raw = () => parseYaml(readFileSync(POLICY_PATH, "utf8"));

  it("team and priority come from the agent's registration", () => {
    const p = loadPolicy(POLICY_PATH);
    expect(p.agents["finance-reporting"]).toMatchObject({ team: "finance", priority: "low", used_by_roles: ["finance_analyst"] });
    expect(p.agents["support-bot"]).toMatchObject({ team: "support", priority: "high" });
    expect(p.agents["analytics-agent"]).toMatchObject({ team: "analytics", priority: "low" });
  });

  it("finance-reporting reads refund totals only: no single refund, no orders", async () => {
    const e = await Engine.create({ policy: loadPolicy(POLICY_PATH), dataDir: DATA_DIR });
    const fin: Principal = { subject: "fran@corp.example", role: "finance_analyst", attributes: {}, agent: "finance-reporting" };
    const ok = await e.query(fin, "SELECT reason, sum(amount) AS total, count(*) AS n FROM refunds GROUP BY reason");
    expect(ok.decision).toBe("allow");
    expect((await e.query(fin, "SELECT amount FROM refunds")).reasons.map((r) => r.code)).toContain("AGGREGATE_ONLY_NOT_AGGREGATED");
    expect((await e.query(fin, "SELECT order_id FROM refunds")).decision).toBe("deny");
    expect((await e.query(fin, "SELECT count(*) FROM orders")).reasons.map((r) => r.code)).toEqual(["TABLE_NOT_ALLOWED"]);
    expect((await e.query(fin, "SELECT sum(amount) FROM refunds WHERE refund_id = 7")).decision).toBe("deny");
  });

  it("refuses a team cap above the fleet cap and an agent in an unlisted team", () => {
    const a = raw();
    a.fleet.database.teams.finance.max_concurrent_queries = 11;
    expect(() => PolicySchema.parse(a)).toThrow(/exceeds the fleet cap/);
    const b = raw();
    b.agents["support-bot"].team = "nobody";
    expect(() => PolicySchema.parse(b)).toThrow(/not listed/);
  });
});
