/**
 * Fleet admission across real server processes (ADR 0014): six `gdm serve` processes, two per team,
 * each sending five queries at once, on one SQLite file and on shared Postgres. Every database call
 * waits GDM_BENCH_DELAY_MS more and its start and end go to GDM_BENCH_TRACE, one file per process;
 * the peak is counted from those files, independently of the admission code and its event log.
 */
import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FleetEvent } from "../src/admission.js";
import { PostgresStore, readStateUrl } from "../src/pgstate.js";
import { requireData } from "./helpers.js";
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
  { name: "one SQLite file", env: (dir: string) => ({ GDM_STATE: join(dir, "state.db") }) },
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
    const specs = TEAMS.flatMap((t) => [...Array(PER_TEAM).keys()].map((j) => ({ ...t, j })));
    servers = await Promise.all(
      specs.map(async (t, i) => ({
        sql: t.sql,
        s: await startServer(i, t.subject, {
          ...setup.env(dir),
          GDM_AGENT: t.agent,
          GDM_SERVER_ID: `p${i}`,
          GDM_RUN_ID: "processes",
          GDM_BENCH_DELAY_MS: "300",
          GDM_BENCH_TRACE: join(dir, `trace-${i}.jsonl`),
          GDM_FLEET_EVENTS: join(dir, `events-${i}.jsonl`),
        }),
      })),
    );
    // Warm up each server (its per-scope database) so the burst measures admission, not loading.
    await Promise.all(servers.map(({ s }) => s.call("list_datasets")));
    results = (await Promise.all(servers.map(({ s, sql }) => Promise.all([...Array(CALLS).keys()].map(() => s.call("query", { sql })))))).flat();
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

  it("every call is allowed or busy (retryable), most are allowed", () => {
    const decisions = results.map((r) => r.decision);
    expect(decisions.every((d) => d === "allow" || d === "busy")).toBe(true);
    expect(results.filter((r) => r.decision === "busy").every((r) => r.retryable === true && r.retryAfterMs > 0)).toBe(true);
    expect(decisions.filter((d) => d === "allow").length).toBeGreaterThanOrEqual(results.length * 0.8);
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
