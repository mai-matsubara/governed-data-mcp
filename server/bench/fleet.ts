/**
 * Fleet admission benchmark (ADR 0014). No model: simulated clients send fixed `query` calls over
 * MCP (HTTP, bearer tokens) to three `gdm serve-http` processes that share Postgres state.
 *
 *   npx tsx bench/fleet.ts [--conditions A,B,C] [--clients 1,10,50,100] [--runs 5] [--duration 8000]
 *                          [--delay 200] [--kill] [--sample DIR] [--out FILE] [--aging MS] [--live]
 *
 * Conditions: A no fleet section (as before ADR 0014); B global and team caps; C caps and priorities.
 * Clients: 40 % finance (finance-reporting), 30 % analytics (analytics-agent), 30 % support, of which
 * two thirds use `support-urgent` (20 % of all clients; priority high in C only). A client sends one
 * query at a time; on busy it waits retryAfterMs and retries, at most 3 times.
 *
 * Every database call is timed by the server process itself (GDM_BENCH_TRACE), independently of the
 * admission code; peaks and cap violations are counted from those timings. Queue waits come from the
 * admission event log (JSONL v1).
 *
 * --live prints one JSON line per phase of a run on stdout and writes calls as they start and end
 * (calls-live.jsonl), for the dashboard (`dashboard/live/server.mjs --source real`).
 *
 * The bench signs its own access tokens with a key made for the run (as the local authorization
 * server would); subjects are synthetic. Needs `npm run build` and `gdm pg-state-setup`.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { appendFileSync, copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SignJWT } from "jose";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { loadOrCreateKey, type SigningKey } from "../src/oauth.js";
import { PostgresStore, readStateUrl } from "../src/pgstate.js";
import type { FleetEvent } from "../src/admission.js";

const ROOT = join(import.meta.dirname, "..", "..");
const CLI = join(ROOT, "server", "dist", "src", "cli.js");
const SERVERS = 3;
const MAX_RETRIES = 3;
const LEASE_MS = 6000; // shorter than policy.yaml's 15 s so the kill run stays short; still > the 5 s query timeout
const CAPS = { global: 10, teams: { finance: 4, analytics: 3, support: 3 } as Record<string, number> };

type Condition = "A" | "B" | "C";

/** What each kind of client sends. `real` is used when there is no injected delay. */
const KINDS = [
  { kind: "finance", team: "finance", agent: "finance-reporting", role: "finance_analyst", attrs: {}, share: 0.4, high: false,
    sql: "SELECT reason, count(*) AS n FROM refunds GROUP BY reason",
    real: "SELECT reason, date_trunc('month', requested_at) AS m, sum(amount) AS total, count(*) AS n FROM refunds GROUP BY ALL" },
  { kind: "analytics", team: "analytics", agent: "analytics-agent", role: "analyst", attrs: {}, share: 0.3, high: false,
    sql: "SELECT region, count(*) AS n FROM orders GROUP BY region",
    real: "SELECT a.status, count(*) AS n, avg(b.amount) AS m FROM orders a JOIN orders b ON date_trunc('week', a.order_date) = date_trunc('week', b.order_date) AND a.amount < b.amount GROUP BY a.status" },
  { kind: "support", team: "support", agent: "support-bot", role: "support_agent", attrs: { region: "EMEA" }, share: 0.1, high: false,
    sql: "SELECT status, count(*) AS n FROM orders GROUP BY status",
    real: "SELECT a.status, count(*) AS n FROM orders a JOIN orders b ON date_trunc('month', a.order_date) = date_trunc('month', b.order_date) AND a.amount < b.amount GROUP BY a.status" },
  { kind: "urgent", team: "support", agent: "support-urgent", role: "support_agent", attrs: { region: "EMEA" }, share: 0.2, high: true,
    sql: "SELECT status, count(*) AS n FROM orders GROUP BY status",
    real: "SELECT a.status, count(*) AS n FROM orders a JOIN orders b ON date_trunc('month', a.order_date) = date_trunc('month', b.order_date) AND a.amount < b.amount GROUP BY a.status" },
];

function kindsFor(n: number) {
  // Deterministic assignment by share: client i gets the kind whose cumulative share covers i/n.
  return [...Array(n).keys()].map((i) => {
    const x = (i + 0.5) / n;
    let acc = 0;
    for (const k of KINDS) if (x < (acc += k.share)) return k;
    return KINDS[KINDS.length - 1]!;
  });
}

function policyFor(c: Condition, agingMs?: number): string {
  const p = parseYaml(readFileSync(join(ROOT, "policy", "policy.yaml"), "utf8"));
  p.agents["support-urgent"] = { ...structuredClone(p.agents["support-bot"]), description: "Benchmark: support-bot registered as a second, urgent agent." };
  for (const a of Object.values(p.agents) as Record<string, unknown>[]) {
    a.priority = "low";
    delete a.quotas;
  }
  // Daily quotas are not what is measured here; a fast client must not run into them.
  p.defaults.queries_per_day = 1_000_000;
  p.defaults.rows_per_day = 100_000_000;
  for (const r of Object.values(p.roles) as Record<string, unknown>[]) delete r.quotas;
  if (c === "C") p.agents["support-urgent"].priority = "high";
  if (c === "A") delete p.fleet;
  else p.fleet.database.lease_ms = LEASE_MS;
  if (c !== "A" && agingMs !== undefined) p.fleet.database.low_priority_aging_ms = agingMs;
  return stringifyYaml(p);
}

const freePort = () =>
  new Promise<number>((resolve) => {
    const s = createServer();
    s.listen(0, "127.0.0.1", () => {
      const port = (s.address() as { port: number }).port;
      s.close(() => resolve(port));
    });
  });

interface Srv {
  i: number;
  proc: ChildProcess;
  mcpUrl: URL;
  exited: Promise<void>;
}

/** Server processes still running, stopped when the bench itself is told to stop. */
const running = new Set<ChildProcess>();
for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.on(sig, () => {
    for (const p of running) p.kill("SIGTERM");
    process.exit(130);
  });
}

/** Three servers; all trust the token issuer that server 0 runs, whose signing key is in `dir`/keys. */
async function startServers(dir: string, runId: string, schema: string, delay: number, live = false): Promise<{ servers: Srv[]; authUrl: string }> {
  const ports = await Promise.all([...Array(SERVERS * 2)].map(freePort));
  const authUrl = `http://localhost:${ports[0]}`;
  const out: Srv[] = [];
  for (let i = 0; i < SERVERS; i++) {
    const mcpUrl = new URL(`http://localhost:${ports[SERVERS + i]}/mcp`);
    const env: Record<string, string> = {
      ...(process.env as Record<string, string>),
      GDM_POLICY: join(dir, "policy.yaml"),
      GDM_KEYS: join(dir, "keys"),
      GDM_STATE_STORE: "postgres",
      GDM_STATE_SCHEMA: schema,
      GDM_AUTH_PORT: String(ports[i]),
      GDM_HTTP_PORT: String(ports[SERVERS + i]),
      GDM_AUTH_URL: authUrl,
      GDM_MCP_URL: mcpUrl.toString(),
      GDM_SERVER_ID: `s${i}`,
      GDM_RUN_ID: runId,
      GDM_FLEET_EVENTS: join(dir, `events-s${i}.jsonl`),
      GDM_BENCH_TRACE: join(dir, `trace-s${i}.jsonl`),
      ...(live ? { GDM_BENCH_STARTS: join(dir, `starts-s${i}.jsonl`) } : {}),
      ...(delay ? { GDM_BENCH_DELAY_MS: String(delay) } : {}),
    };
    const proc = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", CLI, "serve-http"], { env, stdio: ["ignore", "ignore", "pipe"] });
    running.add(proc);
    proc.on("exit", () => running.delete(proc));
    let err = "";
    const ready = new Promise<void>((resolve, reject) => {
      proc.stderr!.on("data", (d: Buffer) => {
        err += d.toString();
        appendFileSync(join(dir, `stderr-s${i}.log`), d);
        if (err.includes("governed-data-mcp: MCP")) resolve();
      });
      proc.on("exit", (code) => reject(new Error(`server ${i} exited (${code}): ${err.slice(-500)}`)));
    });
    const exited = new Promise<void>((r) => proc.on("exit", () => r()));
    await ready;
    out.push({ i, proc, mcpUrl, exited });
  }
  return { servers: out, authUrl };
}

async function token(key: SigningKey, issuer: string, aud: URL, subject: string, k: (typeof KINDS)[number]) {
  const now = Math.floor(Date.now() / 1000);
  return new SignJWT({ role: k.role, attrs: k.attrs, client_id: "bench", scope: "", act: { sub: k.agent } })
    .setProtectedHeader({ alg: "ES256", kid: key.kid, typ: "at+jwt" })
    .setIssuer(issuer)
    .setSubject(subject)
    .setAudience(aud.toString())
    .setIssuedAt(now)
    .setExpirationTime(now + 3600)
    .setJti(randomUUID())
    .sign(key.privateKey);
}

interface CallRec {
  c: number;
  kind: string;
  team: string;
  high: boolean;
  s: number;
  e: number;
  d: string;
  reason: string | null;
  attempts: number;
  busy: number;
  request_id: string | null;
  request_ids: string[];
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function runOnce(opts: { c: Condition; n: number; duration: number; delay: number; kill?: boolean; keep?: string; aging?: number; live?: boolean }) {
  const say = (phase: string, more: object = {}) => {
    if (opts.live) process.stdout.write(`${JSON.stringify({ phase, c: opts.c, n: opts.n, duration: opts.duration, ...more })}\n`);
  };
  say("starting");
  const runId = `bench-${opts.c}-n${opts.n}-${randomBytes(3).toString("hex")}`;
  const dir = mkdtempSync(join(tmpdir(), "gdm-bench-"));
  mkdirSync(join(dir, "keys"));
  copyFileSync(join(ROOT, "var", "keys", "pg-state.json"), join(dir, "keys", "pg-state.json"));
  writeFileSync(join(dir, "policy.yaml"), policyFor(opts.c, opts.aging));
  const key = await loadOrCreateKey(join(dir, "keys"));
  const schema = `gdm_bench_${randomBytes(4).toString("hex")}`;
  const { servers, authUrl: issuer } = await startServers(dir, runId, schema, opts.delay, opts.live);
  const authUrl = new URL(issuer);
  const kinds = kindsFor(opts.n);

  const clients = await Promise.all(
    kinds.map(async (k, i) => {
      const srv = servers[i % SERVERS]!;
      const tok = await token(key, authUrl.toString(), srv.mcpUrl, `bench-${i}@corp.example`, k);
      // The server prints its ready line right after asking to listen; give the socket a moment.
      for (let attempt = 0; ; attempt++) {
        const client = new Client({ name: `bench-${i}`, version: "0" });
        try {
          await client.connect(new StreamableHTTPClientTransport(srv.mcpUrl, { requestInit: { headers: { Authorization: `Bearer ${tok}` } } }));
          return { i, k, srv, client };
        } catch (e) {
          if (attempt >= 20) throw e;
          await sleep(100);
        }
      }
    }),
  );
  const call = async (cl: (typeof clients)[number]) => {
    const r = await cl.client.callTool({ name: "query", arguments: { sql: opts.delay ? cl.k.sql : cl.k.real } });
    return JSON.parse((r.content as { text: string }[])[0]!.text) as Record<string, any>;
  };
  // Warm up: each server builds one database per scope on first use; not part of the measurement.
  const seen = new Set<string>();
  for (const cl of clients) {
    const key2 = `${cl.srv.i}:${cl.k.agent}`;
    if (seen.has(key2)) continue;
    seen.add(key2);
    await call(cl);
  }

  const recs: CallRec[] = [];
  const note = (rec: object) => {
    if (opts.live) appendFileSync(join(dir, "calls-live.jsonl"), `${JSON.stringify(rec)}\n`);
  };
  const t0 = Date.now();
  say("started", { dir, run_id: runId, t0, caps: CAPS, servers: servers.map((s) => `s${s.i}`) });
  const deadline = t0 + opts.duration;
  let killedAt: number | null = null;
  const dead = new Set<number>();
  if (opts.kill) {
    setTimeout(() => {
      killedAt = Date.now();
      dead.add(SERVERS - 1);
      servers[SERVERS - 1]!.proc.kill("SIGKILL");
    }, Math.floor(opts.duration / 3));
  }
  await Promise.all(
    clients.map(async (cl) => {
      while (Date.now() < deadline && !dead.has(cl.srv.i)) {
        const s = Date.now();
        let d = "error";
        let reason: string | null = null;
        let attempts = 0;
        let busy = 0;
        const ids: string[] = [];
        note({ c: cl.i, team: cl.k.team, high: cl.k.high, s });
        try {
          for (;;) {
            attempts++;
            const r = await call(cl);
            d = r.decision;
            reason = (r.reasons as { code: string }[] | undefined)?.[0]?.code ?? null;
            if (typeof r.request_id === "string") ids.push(r.request_id);
            if (d !== "busy" || attempts > MAX_RETRIES) break;
            busy++;
            await sleep(r.retryAfterMs ?? 1000);
          }
          if (d === "busy") busy++;
        } catch {
          if (dead.has(cl.srv.i)) return; // its server was killed
          d = "error";
          reason = "CLIENT_ERROR";
        }
        // request_id: the last attempt's (the one `d` is from); request_ids: every attempt, busy ones included.
        const rec: CallRec = { c: cl.i, kind: cl.k.kind, team: cl.k.team, high: cl.k.high, s, e: Date.now(), d, reason, attempts, busy, request_id: ids.at(-1) ?? null, request_ids: ids };
        recs.push(rec);
        note(rec);
      }
    }),
  );
  await Promise.all(clients.map((cl) => cl.client.close().catch(() => {})));
  for (const s of servers) if (!dead.has(s.i)) s.proc.kill("SIGTERM");
  await Promise.all(servers.map((s) => s.exited));

  const traces = readJsonl<{ s: number; e: number; team: string | null }>(dir, "trace-");
  const events = readJsonl<FleetEvent>(dir, "events-");
  const m = metrics(opts, recs, traces, events, t0, deadline, killedAt);
  say("finished", { metrics: m });
  if (opts.keep) {
    const to = join(opts.keep, `${opts.c}-n${opts.n}${opts.kill ? "-kill" : ""}${opts.delay ? "" : "-real"}`);
    mkdirSync(to, { recursive: true });
    for (const f of readdirSync(dir).filter((f) => f.startsWith("events-") || f.startsWith("trace-"))) cpSync(join(dir, f), join(to, f));
    writeFileSync(join(to, "calls.jsonl"), recs.map((r) => JSON.stringify(r)).join("\n") + "\n");
    writeFileSync(join(to, "run.json"), JSON.stringify({ run_id: runId, ...opts, keep: undefined, t0, deadline, killedAt, caps: CAPS, metrics: m }, null, 2) + "\n");
  }
  const st = new PostgresStore(readStateUrl(join(dir, "keys", "pg-state.json")), schema);
  await st.write(async () => {});
  await st.pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
  await st.close();
  return { runId, ...m } as Record<string, any>;
}

function readJsonl<T>(dir: string, prefix: string): T[] {
  return readdirSync(dir)
    .filter((f) => f.startsWith(prefix))
    .flatMap((f) => readFileSync(join(dir, f), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as T));
}

function pct(xs: number[], p: number): number | null {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))]!;
}

/** Most intervals open at once, and how many starts pushed the count above `cap`. */
function overlap(xs: { s: number; e: number }[], cap: number) {
  const pts = xs.flatMap((x) => [[x.s, 1], [x.e, -1]] as [number, number][]).sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  let n = 0;
  let peak = 0;
  let over = 0;
  for (const [, d] of pts) {
    n += d;
    if (d > 0 && n > cap) over++;
    peak = Math.max(peak, n);
  }
  return { peak, over };
}

function metrics(
  opts: { c: Condition; n: number; duration: number; delay: number; kill?: boolean },
  recs: CallRec[],
  traces: { s: number; e: number; team: string | null }[],
  events: FleetEvent[],
  t0: number,
  deadline: number,
  killedAt: number | null,
) {
  const done = recs.filter((r) => r.e <= deadline + 10_000);
  const ok = done.filter((r) => r.d === "allow");
  const g = overlap(traces, CAPS.global);
  const teams = Object.fromEntries(Object.entries(CAPS.teams).map(([t, cap]) => [t, overlap(traces.filter((x) => x.team === t), cap)]));
  const admitted = events.filter((e) => e.event === "admitted");
  const attempts = done.reduce((a, r) => a + r.attempts, 0);
  const busyAttempts = done.reduce((a, r) => a + r.busy, 0);
  const comp = (rs: CallRec[]) => rs.map((r) => r.e - r.s);
  const hi = ok.filter((r) => r.high);
  const lo = ok.filter((r) => !r.high);
  const out: Record<string, unknown> = {
    condition: opts.c,
    clients: opts.n,
    delay_ms: opts.delay,
    duration_ms: opts.duration,
    calls: done.length,
    success_rate: done.length ? ok.length / done.length : null,
    throughput_qps: ok.filter((r) => r.e <= deadline).length / (opts.duration / 1000),
    busy_attempt_rate: attempts ? busyAttempts / attempts : 0,
    gave_up_busy: done.filter((r) => r.d === "busy").length,
    errors: done.filter((r) => r.d === "error").length,
    queue_wait_p50: pct(admitted.map((e) => e.queue_wait_ms!), 50) ?? 0,
    queue_wait_p95: pct(admitted.map((e) => e.queue_wait_ms!), 95) ?? 0,
    queue_wait_max: admitted.length ? Math.max(...admitted.map((e) => e.queue_wait_ms!)) : 0,
    exec_p50: pct(traces.map((x) => x.e - x.s), 50),
    exec_p95: pct(traces.map((x) => x.e - x.s), 95),
    completion_p50: pct(comp(ok), 50),
    completion_p95: pct(comp(ok), 95),
    high_completion_p50: pct(comp(hi), 50),
    high_completion_p95: pct(comp(hi), 95),
    low_completion_p95: pct(comp(lo), 95),
    low_allowed: lo.length,
    aged_admissions: admitted.filter((e) => e.aged).length,
    peak_global: g.peak,
    peak_teams: Object.fromEntries(Object.entries(teams).map(([t, v]) => [t, v.peak])),
    cap_violations: opts.c === "A" ? null : g.over + Object.values(teams).reduce((a, v) => a + v.over, 0),
  };
  if (killedAt !== null) {
    const reclaimed = events.filter((e) => e.event === "slot_reclaimed").map((e) => Date.parse(e.ts));
    out.killed_at_ms = killedAt - t0;
    out.slots_reclaimed = reclaimed.length;
    out.reclaimed_after_ms = reclaimed.length ? Math.max(...reclaimed) - killedAt : null;
    // Throughput per second, and how long after the kill it is back to 90 % of before.
    const per = (a: number, b: number) => ok.filter((r) => r.e >= a && r.e < b).length / ((b - a) / 1000);
    const before = per(t0 + 1000, killedAt);
    let back: number | null = null;
    for (let t = killedAt; t + 1000 <= deadline; t += 250) {
      if (per(t, t + 1000) >= 0.9 * before) {
        back = t + 1000 - killedAt;
        break;
      }
    }
    out.throughput_before_kill = before;
    out.recovered_after_ms = back;
  }
  return out;
}

async function main() {
  const arg = (name: string, d: string) => {
    const i = process.argv.indexOf(`--${name}`);
    return i >= 0 ? process.argv[i + 1]! : d;
  };
  const conditions = arg("conditions", "A,B,C").split(",") as Condition[];
  const ns = arg("clients", "1,10,50,100").split(",").map(Number);
  const runs = Number(arg("runs", "5"));
  const duration = Number(arg("duration", "8000"));
  const delay = Number(arg("delay", "200"));
  const kill = process.argv.includes("--kill");
  const live = process.argv.includes("--live");
  const keep = process.argv.includes("--sample") ? arg("sample", "") : undefined;
  // Exploratory only (not part of the acceptance runs): another aging threshold for condition B/C.
  const aging = process.argv.includes("--aging") ? Number(arg("aging", "")) : undefined;
  const outFile = arg("out", join(ROOT, "reports", "fleet-bench", "runs.jsonl"));
  if (!existsSync(CLI)) throw new Error("build the server first: npm run build");
  mkdirSync(join(outFile, ".."), { recursive: true });
  for (let r = 0; r < runs; r++) {
    for (const n of ns) {
      for (const c of conditions) {
        const m = await runOnce({ c, n, duration, delay, kill, keep: r === 0 ? keep : undefined, aging, live });
        appendFileSync(outFile, JSON.stringify({ rep: r, ...(aging !== undefined ? { aging_ms: aging } : {}), ...m }) + "\n");
        process.stderr.write(`${c} n=${n} rep=${r}: ok ${(Number(m.success_rate) * 100).toFixed(1)}% ${Number(m.throughput_qps).toFixed(1)} q/s peak ${m.peak_global} viol ${m.cap_violations} qw95 ${m.queue_wait_p95} exec95 ${m.exec_p95}\n`);
      }
    }
  }
}

main().catch((e) => {
  process.stderr.write(`${(e as Error).stack}\n`);
  process.exit(1);
});
