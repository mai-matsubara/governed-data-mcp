/**
 * Fleet admission across real server processes (ADR 0014): six `gdm serve` processes, two per team,
 * each sending five queries at once, on one SQLite file and on shared Postgres. Every database call
 * waits GDM_BENCH_DELAY_MS more and its start and end go to GDM_BENCH_TRACE, one file per process;
 * the peak is counted from those files, independently of the admission code and its event log.
 *
 * The caps are policy.yaml's; only the wait is longer (MAX_WAIT_MS). The burst needs about 1.9 s of
 * database time, close to policy.yaml's 2 s wait, so with that wait how many calls end busy depends
 * on the machine. This test is about the caps and about every waiting call being admitted once a
 * slot is free; giving up after the wait is covered in fleet-admission.test.ts.
 *
 * On the SQLite file another process also holds the write lock for STALL_MS during the burst, longer
 * than a waiter's lease (1 s): every server is blocked meanwhile, and the first one to get the lock
 * finds the others' waiter rows expired. Each server must register its waiters again.
 */
import { randomBytes } from "node:crypto";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse as parseYaml, stringify as toYaml } from "yaml";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FleetEvent } from "../src/admission.js";
import { PostgresStore, readStateUrl } from "../src/pgstate.js";
import { POLICY_PATH, requireData } from "./helpers.js";
import { startServer, type Server } from "./fleet.js";
import { pgStateAvailable, STATE_FILE } from "./stores.js";

const CAPS: Record<string, number> = { finance: 4, analytics: 3, support: 3 };
const TEAMS = [
  { team: "finance", subject: "fran@corp.example", agent: "finance-reporting", sql: "SELECT reason, sum(amount) AS total FROM refunds GROUP BY reason" },
  { team: "analytics", subject: "ana@corp.example", agent: "analytics-agent", sql: "SELECT region, count(*) AS n FROM orders GROUP BY region" },
  { team: "support", subject: "sam@corp.example", agent: "support-bot", sql: "SELECT count(*) AS n FROM orders" },
];
const PER_TEAM = 2;
const CALLS = 5;
const MAX_WAIT_MS = 30_000;
const STALL_MS = 1200;

/** Holds the SQLite file's write lock for `ms`, from another process. */
function holdLock(file: string, ms: number): Promise<void> {
  const code = `const { DatabaseSync } = require("node:sqlite");
const d = new DatabaseSync(${JSON.stringify(file)});
d.exec("PRAGMA busy_timeout = 5000");
d.exec("BEGIN IMMEDIATE");
Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ${ms});
d.exec("COMMIT");`;
  return new Promise((resolve, reject) => {
    const c = spawn(process.execPath, ["-e", code], { stdio: "inherit" });
    c.on("error", reject);
    c.on("exit", (n) => (n === 0 ? resolve() : reject(new Error(`lock holder exited ${n}`))));
  });
}

interface Interval {
  s: number;
  e: number;
  team: string | null;
}

/** Most intervals open at one moment; an interval that ends when another starts does not overlap it. */
export function peak(xs: Interval[]): number {
  const pts = xs.flatMap((x) => [
    [x.s, 1],
    [x.e, -1],
  ]) as [number, number][];
  pts.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  let n = 0;
  let max = 0;
  for (const [, d] of pts) max = Math.max(max, (n += d));
  return max;
}

const setups = [
  { name: "one SQLite file", env: (dir: string) => ({ GDM_STATE: join(dir, "state.db") }), stall: true },
  ...(pgStateAvailable
    ? [{ name: "shared Postgres", env: (dir: string) => ({ GDM_STATE_STORE: "postgres", GDM_STATE_SCHEMA: `gdm_t_${dir.slice(-6).toLowerCase().replace(/[^a-z0-9]/g, "x")}` }) }]
    : []),
];

beforeAll(() => {
  requireData(); // dist/ is built once by test/global-setup.ts
});

describe.each(setups)("fleet admission across 6 server processes, $name", (setup) => {
  let dir: string;
  let servers: { s: Server; sql: string }[] = [];
  let results: Record<string, any>[] = [];

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), `gdm-fleetp-${randomBytes(3).toString("hex")}-`));
    const pol = parseYaml(readFileSync(POLICY_PATH, "utf8"));
    pol.fleet.database.max_wait_ms = MAX_WAIT_MS;
    writeFileSync(join(dir, "policy.yaml"), toYaml(pol));
    const specs = TEAMS.flatMap((t) => [...Array(PER_TEAM).keys()].map((j) => ({ ...t, j })));
    servers = await Promise.all(
      specs.map(async (t, i) => ({
        sql: t.sql,
        s: await startServer(i, t.subject, {
          ...setup.env(dir),
          GDM_POLICY: join(dir, "policy.yaml"),
          GDM_AGENT: t.agent,
          GDM_SERVER_ID: `p${i}`,
          GDM_RUN_ID: "processes",
          GDM_BENCH_DELAY_MS: "300",
          GDM_BENCH_TRACE: join(dir, `trace-${i}.jsonl`),
          GDM_FLEET_EVENTS: join(dir, `events-${i}.jsonl`),
        }),
      })),
    );
    // Every server answers before the burst. (This does not build the per-scope database: the first
    // query does, inside its slot.)
    await Promise.all(servers.map(({ s }) => s.call("list_datasets")));
    const stall = "stall" in setup ? new Promise((r) => setTimeout(r, 300)).then(() => holdLock(join(dir, "state.db"), STALL_MS)) : Promise.resolve();
    results = (await Promise.all(servers.map(({ s, sql }) => Promise.all([...Array(CALLS).keys()].map(() => s.call("query", { sql })))))).flat();
    await stall;
  }, 90_000);

  afterAll(async () => {
    await Promise.all(servers.map(({ s }) => s.close()));
    const schema = servers[0]?.s.env.GDM_STATE_SCHEMA;
    if (schema) {
      const st = new PostgresStore(readStateUrl(STATE_FILE), schema);
      await st.write(async () => {});
      await st.pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      await st.close();
    }
  });

  const traces = (): Interval[] =>
    servers.flatMap((_, i) => {
      const f = join(dir, `trace-${i}.jsonl`);
      return existsSync(f) ? readFileSync(f, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l) as Interval) : [];
    });

  it("every call is admitted once a slot is free: none is lost while waiting", () => {
    expect(results.map((r) => r.decision)).toEqual(results.map(() => "allow"));
  });

  it("the database never ran more than 10 queries at once, nor any team more than its cap", () => {
    const xs = traces();
    const all = peak(xs);
    process.stderr.write(`[fleet] processes, ${setup.name}: peak ${all}, per team ${JSON.stringify(Object.fromEntries(TEAMS.map((t) => [t.team, peak(xs.filter((x) => x.team === t.team))])))}\n`);
    expect(all).toBeLessThanOrEqual(10);
    expect(all).toBeGreaterThanOrEqual(6);
    for (const t of TEAMS) expect(peak(xs.filter((x) => x.team === t.team))).toBeLessThanOrEqual(CAPS[t.team]!);
  });

  it("each server wrote its own event log, v1, with nothing personal in it", () => {
    const events: FleetEvent[] = servers.flatMap((_, i) =>
      readFileSync(join(dir, `events-${i}.jsonl`), "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)),
    );
    expect(new Set(events.map((e) => e.server_id)).size).toBe(servers.length);
    expect(events.every((e) => e.v === 1 && e.run_id === "processes")).toBe(true);
    const admitted = events.filter((e) => e.event === "admitted");
    expect(admitted.length).toBe(results.filter((r) => r.decision === "allow").length);
    expect(Math.max(...admitted.map((e) => e.in_flight!))).toBeLessThanOrEqual(10);
    expect(JSON.stringify(events)).not.toMatch(/@corp\.example|SELECT|refunds/);
  });
});
