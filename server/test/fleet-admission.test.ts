/**
 * The problem ADR 0014 sets out to fix, reproduced on the current code: every agent stays far inside
 * its own daily quota, yet all of their queries reach the shared database at the same moment,
 * because nothing limits how many run at once across the fleet or per team.
 *
 * The database is a DelayBackend (each query takes DELAY_MS) shared by every server, so the peak
 * number of queries running at once can be read off it. One server (SQLite or Postgres state), and
 * three servers in this process sharing Postgres state (when `gdm pg-state-setup` was run).
 *
 * The cap checks are `it.fails`: they pass while the caps are broken, and turn red once admission
 * holds them, at which point they become plain `it` (stage 2 of ADR 0014). The peaks are printed.
 */
import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Engine } from "../src/engine.js";
import { PostgresStore } from "../src/pgstate.js";
import { loadPolicy, type Policy, type Principal } from "../src/policy.js";
import { Service, type ServiceResult } from "../src/service.js";
import type { Store } from "../src/store.js";
import { DelayBackend } from "./delay-backend.js";
import { DATA_DIR, POLICY_PATH, requireData } from "./helpers.js";
import { dispose, makeStore, storeKinds } from "./stores.js";

/** The limits ADR 0014 proposes for `fleet.database` in policy.yaml. */
const GLOBAL_CAP = 10;
const TEAM_CAPS: Record<string, number> = { finance: 4, analytics: 3, support: 3 };
const TEAMS = Object.keys(TEAM_CAPS);
const AGENTS_PER_TEAM = 3;
const CALLS_PER_TEAM = 20;
const DELAY_MS = 200;
const SERVERS = 3;

/**
 * Registered agents, three per team, each a copy of analytics-agent. The team is known to the test
 * only (from the agent's name): the current policy has no notion of a team.
 */
function fleetPolicy(): Policy {
  const policy = loadPolicy(POLICY_PATH);
  const base = policy.agents["analytics-agent"]!;
  for (const team of TEAMS) {
    for (let j = 0; j < AGENTS_PER_TEAM; j++) policy.agents[`${team}-bot-${j}`] = structuredClone(base);
  }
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
async function burst(services: Service[], db: DelayBackend): Promise<Burst> {
  db.reset();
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
  // measured with real `gdm serve` processes in stage 2.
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

describe.each(setups)("fleet without admission: $name", (setup) => {
  const db = new DelayBackend(DELAY_MS, teamOf);
  let stores: Store[] = [];
  let services: Service[] = [];
  let first: Burst;

  beforeAll(async () => {
    stores = setup.make(`gdm_t_${randomBytes(5).toString("hex")}`);
    // One engine per server, all in front of the same database.
    services = await Promise.all(
      stores.map(async (s) => new Service(await Engine.create({ policy: fleetPolicy(), dataDir: DATA_DIR, backend: db }), s)),
    );
    first = await burst(services, db);
    report(setup.name, first);
  }, 60_000);

  afterAll(async () => {
    // Shared stores: drop the schema once, close the rest.
    if (stores[0]) await dispose(stores[0]);
    for (const s of stores.slice(1)) {
      if (s instanceof PostgresStore) await s.ready.catch(() => {});
      await s.close();
    }
  });

  it("every call is allowed and uses 1 of its person's daily queries: the daily quotas do not see the burst", async () => {
    expect(first.results.map((r) => r.decision)).toEqual(callers.map(() => "allow"));
    expect(db.started).toBe(callers.length);
    const used = await stores[0]!.usageToday(callers[0]!.subject, "query", new Date().toISOString().slice(0, 10));
    expect(used.calls).toBe(1);
  });

  it.fails(`at most ${GLOBAL_CAP} queries run on the database at once`, async () => {
    const b = await burst(services, db);
    expect(b.peak).toBeLessThanOrEqual(GLOBAL_CAP);
  });

  it.fails(`no team has more than its cap (${JSON.stringify(TEAM_CAPS)}) running at once`, async () => {
    const b = await burst(services, db);
    for (const team of TEAMS) expect(b.teamPeak[team] ?? 0).toBeLessThanOrEqual(TEAM_CAPS[team]!);
  });
});
