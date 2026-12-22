#!/usr/bin/env node
// Live view: serves the dashboard and streams the fleet event logs to it over server-sent events,
// by tailing the JSONL files as they are written. Node built-ins only.
//
//   node dashboard/live/server.mjs                       simulated burst (default): files are
//                                                        written in real time by the simulator
//   node dashboard/live/server.mjs --source real         Start burst runs the benchmark on this machine:
//                                                        three real servers without a limit, then with
//                                                        one (needs `npm run build`, the generated data
//                                                        and `gdm pg-state-setup`)
//   node dashboard/live/server.mjs --source files --manifest path/to/manifest.json
//                                                        tail the files real servers write
// Options: --port 8765  --host 127.0.0.1  --out <dir for simulated files, default var/dashboard-live>
//
// Open http://127.0.0.1:8765/ . The replay page is served too: /replay/.

import { createServer } from "node:http";
import { appendFileSync, mkdirSync, openSync, readFileSync, readSync, closeSync, rmSync, statSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { dirname, extname, join, normalize, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { DEFAULT_FLEET, simulate } from "../lib/sim.js";
import { MANIFEST_FORMAT, runEntry, runFiles } from "../lib/manifest.js";

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "..");
const repo = resolve(root, "..");
const args = Object.fromEntries(
  process.argv.slice(2).reduce((acc, a, i, all) => (a.startsWith("--") ? [...acc, [a.slice(2), all[i + 1]]] : acc), []),
);
const PORT = Number(args.port ?? 8765);
const HOST = args.host ?? "127.0.0.1";
const SOURCE = args.source ?? "sim";
const OUT = resolve(args.out ?? join(repo, "var", "dashboard-live"));

// ---------- state shared with the browser ----------
/** @type {{manifest: object, live: object, tails: Tail[]}} */
let current = emptySession();
const clients = new Set();

function emptySession() {
  return {
    manifest: {
      format: MANIFEST_FORMAT,
      title: "The same burst, with and without fleet admission",
      synthetic: SOURCE === "sim",
      note: SOURCE === "sim" ? "Live simulation: a model of the database, not measured on a server." : "",
      reference_fleet: DEFAULT_FLEET,
      default_pair: [],
      runs: [],
    },
    live: { source: SOURCE, started_at: null, can_burst: SOURCE !== "files", can_kill: false },
    tails: [],
  };
}

function send(res, event, data) {
  res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}
function broadcast(event, data) {
  for (const res of clients) send(res, event, data);
}
function publicManifest() {
  // file paths stay on this machine; the browser gets lines over the stream
  return { ...current.manifest, runs: current.manifest.runs.map(({ events: _e, client_map: _c, ...r }) => ({ ...r, events: [] })) };
}
function announce() {
  const payload = { manifest: publicManifest(), live: current.live };
  for (const res of clients) {
    send(res, "manifest", payload);
    for (const t of current.tails) for (const line of t.lines) send(res, "line", { run: t.run, kind: t.kind, line });
  }
}

// ---------- tailing ----------
class Tail {
  constructor(run, kind, path) {
    Object.assign(this, { run, kind, path, offset: 0, rest: "", lines: [] });
  }
  poll() {
    let size;
    try {
      size = statSync(this.path).size;
    } catch {
      return; // not written yet
    }
    if (size < this.offset) {
      // truncated or replaced: start over
      this.offset = 0;
      this.rest = "";
    }
    if (size === this.offset) return;
    const fd = openSync(this.path, "r");
    const buf = Buffer.alloc(size - this.offset);
    readSync(fd, buf, 0, buf.length, this.offset);
    closeSync(fd);
    this.offset = size;
    const text = this.rest + buf.toString("utf8");
    const parts = text.split("\n");
    this.rest = parts.pop() ?? ""; // an incomplete last line waits for the next poll
    for (const line of parts) {
      if (!line.trim()) continue;
      this.lines.push(line);
      broadcast("line", { run: this.run, kind: this.kind, line });
    }
  }
}

function tailsFor(manifest, base) {
  const tails = [];
  for (const r of manifest.runs) {
    for (const p of r.events) tails.push(new Tail(r.id, "event", resolve(base, p)));
    if (r.client_map) tails.push(new Tail(r.id, "client", resolve(base, r.client_map)));
  }
  return tails;
}

setInterval(() => {
  for (const t of current.tails) t.poll();
}, 100);

// ---------- source: simulator writing files in real time ----------
const sim = { timer: null, pending: [], written: -1, start: 0, dir: null, opts: null, killed: false };

function simRuns(opts, kill) {
  return [
    { id: "A", run: simulate({ ...opts, condition: "A", kill, runId: `live-A-${opts.seed}` }) },
    { id: "C", run: simulate({ ...opts, condition: "C", kill, runId: `live-C-${opts.seed}` }) },
  ];
}

function linesOf(runs) {
  const out = [];
  for (const { id, run } of runs) for (const f of runFiles(run, id)) out.push(f);
  return out.sort((a, b) => a.t - b.t);
}

function startBurst(nClients) {
  clearInterval(sim.timer);
  const seed = Date.now() % 1_000_000;
  sim.start = Date.now() + 500;
  if (sim.dir) rmSync(sim.dir, { recursive: true, force: true }); // only the previous burst's own folder
  sim.dir = join(OUT, `burst-${seed}`);
  mkdirSync(sim.dir, { recursive: true });
  sim.opts = { seed, clients: nClients, callsPerClient: 3, startedAt: new Date(sim.start).toISOString() };
  sim.killed = false;
  const runs = simRuns(sim.opts);
  sim.pending = linesOf(runs);
  sim.written = -1;
  for (const f of new Set(sim.pending.map((l) => l.path))) {
    mkdirSync(dirname(join(sim.dir, f)), { recursive: true });
    writeFileSync(join(sim.dir, f), "");
  }
  setSession(runs);
  sim.timer = setInterval(writeDue, 20);
}

function setSession(runs, keepTails = false) {
  const manifest = {
    ...emptySession().manifest,
    note: `Live simulation (seed ${sim.opts.seed}): a model of the database, not measured on a server.`,
    default_pair: ["A", "C"],
    runs: runs.map(({ id, run }) => runEntry(run, { id, dir: id })),
  };
  current = {
    manifest,
    live: { source: "sim", started_at: sim.opts.startedAt, can_burst: true, can_kill: !sim.killed },
    tails: keepTails ? current.tails : tailsFor(manifest, sim.dir),
  };
  announce();
}

function writeDue() {
  const now = Date.now() - sim.start;
  const byFile = new Map();
  while (sim.pending.length && sim.pending[0].t <= now) {
    const l = sim.pending.shift();
    sim.written = l.t;
    byFile.set(l.path, (byFile.get(l.path) ?? "") + l.text + "\n");
  }
  for (const [p, text] of byFile) appendFileSync(join(sim.dir, p), text);
  if (!sim.pending.length) clearInterval(sim.timer);
}

function killOne() {
  if (!sim.opts || sim.killed || !sim.pending.length) return false;
  // Re-run the same seeded burst with the kill at this moment. Everything before it is identical
  // (the simulation is deterministic), so only the lines not yet written are replaced.
  const atMs = Math.max(Date.now() - sim.start, sim.written + 1, 0);
  sim.killed = true;
  const runs = simRuns(sim.opts, { server: "s2", atMs });
  sim.pending = linesOf(runs).filter((l) => l.t >= atMs);
  // keep the tails' progress; only the manifest (labels, marks) changes
  setSession(runs, true);
  return true;
}

// ---------- source: files written by real servers ----------
let manifestMtime = 0;
function loadFilesManifest() {
  const path = resolve(args.manifest ?? join(repo, "var", "fleet", "manifest.json"));
  let st;
  try {
    st = statSync(path);
  } catch {
    return;
  }
  if (st.mtimeMs === manifestMtime) return;
  manifestMtime = st.mtimeMs;
  const manifest = JSON.parse(readFileSync(path, "utf8"));
  const live = manifest.live ?? {};
  const first = manifest.runs.map((r) => r.started_at).filter(Boolean).sort()[0] ?? new Date().toISOString();
  current = {
    manifest,
    live: { source: "files", started_at: first, can_burst: !!live.burst_command, can_kill: !!live.kill_command },
    tails: tailsFor(manifest, dirname(path)),
  };
  current.commands = live;
  announce();
}
if (SOURCE === "files") {
  loadFilesManifest();
  setInterval(loadFilesManifest, 500);
}

// ---------- source: the benchmark, run for real on this machine ----------
const REAL_FLEET = { max_concurrent_queries: 10, teams: { finance: { max_concurrent_queries: 4 }, analytics: { max_concurrent_queries: 3 }, support: { max_concurrent_queries: 3 } } };
const REAL_MS = Number(args.duration ?? 8000);
let bench = null; // the running benchmark process

function realEntry(id, label, n, fleet) {
  return {
    id, label, condition: id, source: "bench-live", measured: true, clients: n, servers: ["s0", "s1", "s2"],
    run_id: null, started_at: null, t0: null, fleet, events: [], marks: [], metrics: null,
    client_policy: { kind: "simulated", description: "simulated clients (no model) in a closed loop, retrying busy up to 3 times", duration_ms: REAL_MS },
    backend: { kind: "real", description: "DuckDB in each server process, no added delay" },
    setup: "three gdm serve-http processes sharing Postgres state",
  };
}

function update(live, run) {
  current.live = { ...current.live, ...live };
  if (run) Object.assign(current.manifest.runs.find((r) => r.id === run.id), run);
  broadcast("live", { live: current.live, run: run ?? null });
}

function startReal(n) {
  if (bench) return false;
  current = {
    manifest: {
      ...emptySession().manifest,
      badge: "Live: real servers on this machine",
      note: "Started from this page: server/bench/fleet.ts, conditions A and C, one run each.",
      reference_fleet: REAL_FLEET,
      default_pair: ["A", "C"],
      runs: [realEntry("A", "No fleet limit", n, null), realEntry("C", "Fleet admission: caps and two priorities", n, REAL_FLEET)],
    },
    live: { source: "real", started_at: null, can_burst: false, can_kill: false, phase: "starting", run: "A" },
    tails: [],
  };
  announce();
  mkdirSync(OUT, { recursive: true });
  const cmd = ["bench/fleet.ts", "--conditions", "A,C", "--clients", String(n), "--runs", "1", "--duration", String(REAL_MS), "--delay", "0", "--live", "--out", join(OUT, "real-runs.jsonl")];
  bench = spawn(join(repo, "server", "node_modules", ".bin", "tsx"), cmd, { cwd: join(repo, "server"), stdio: ["ignore", "pipe", "pipe"] });
  let rest = "";
  let err = "";
  bench.stdout.on("data", (d) => {
    const parts = (rest + d).split("\n");
    rest = parts.pop();
    for (const l of parts) if (l.startsWith("{")) onPhase(JSON.parse(l));
  });
  bench.stderr.on("data", (d) => {
    err = (err + d).slice(-2000);
    process.stderr.write(d);
  });
  const ended = (why) => {
    if (!bench) return;
    bench = null;
    update(why ? { phase: "failed", error: why, started_at: null, can_burst: true } : { phase: "done", can_burst: true });
  };
  bench.on("error", (e) => ended(e.message));
  bench.on("close", (code) => ended(code === 0 ? null : (err.split("\n").find((l) => /Error/.test(l)) ?? `the benchmark exited with ${code}`)));
  return true;
}

function onPhase(p) {
  if (p.phase === "started") {
    const file = (f, kind) => new Tail(p.c, kind, join(p.dir, f));
    current.tails.push(
      file("calls-live.jsonl", "call"),
      ...p.servers.flatMap((s, i) => [file(`starts-${s}.jsonl`, `start-${i}`), file(`trace-${s}.jsonl`, `trace-${i}`), file(`events-${s}.jsonl`, "event")]),
    );
    const started_at = new Date(p.t0).toISOString();
    update({ phase: "running", run: p.c, started_at }, { id: p.c, run_id: p.run_id, t0: p.t0, started_at });
  } else if (p.phase === "finished") {
    for (const t of current.tails) t.poll(); // the last lines before the totals
    update({ phase: "finished", run: p.c }, { id: p.c, metrics: p.metrics });
  } else update({ phase: p.phase, run: p.c });
}
for (const sig of ["SIGINT", "SIGTERM"])
  process.on(sig, () => {
    bench?.kill("SIGTERM"); // it stops its own servers
    process.exit(0);
  });

function runCommand(cmd, env) {
  // Commands come from the operator's own manifest on this machine, not from the browser.
  const child = spawn(cmd, { shell: true, stdio: "inherit", env: { ...process.env, ...env } });
  child.on("error", (e) => console.error(`command failed: ${e.message}`));
}

// ---------- HTTP ----------
const TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".jsonl": "text/plain; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
};

async function body(req) {
  let s = "";
  for await (const c of req) {
    s += c;
    if (s.length > 10_000) throw new Error("body too large");
  }
  return s ? JSON.parse(s) : {};
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  try {
    if (url.pathname === "/api/stream") {
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
      clients.add(res);
      send(res, "manifest", { manifest: publicManifest(), live: current.live });
      for (const t of current.tails) for (const line of t.lines) send(res, "line", { run: t.run, kind: t.kind, line });
      const ping = setInterval(() => res.write(": ping\n\n"), 15000);
      req.on("close", () => {
        clearInterval(ping);
        clients.delete(res);
      });
      return;
    }
    if (url.pathname === "/api/burst" && req.method === "POST") {
      const n = Math.max(1, Math.min(100, Math.round(Number((await body(req)).clients) || 100)));
      if (SOURCE === "sim") startBurst(n);
      else if (SOURCE === "real") {
        if (!startReal(n)) return reply(res, 409, "a run is already going");
      }
      else if (current.commands?.burst_command) runCommand(current.commands.burst_command, { GDM_DASH_CLIENTS: String(n) });
      else return reply(res, 409, "no burst command configured");
      return reply(res, 202, "ok");
    }
    if (url.pathname === "/api/kill" && req.method === "POST") {
      if (SOURCE === "sim") return killOne() ? reply(res, 202, "ok") : reply(res, 409, "nothing to kill");
      if (current.commands?.kill_command) {
        runCommand(current.commands.kill_command, {});
        return reply(res, 202, "ok");
      }
      return reply(res, 409, "no kill command configured");
    }
    if (url.pathname === "/") {
      res.writeHead(302, { location: "/replay/?live=1" });
      return res.end();
    }
    // static files under dashboard/
    let p = decodeURIComponent(url.pathname);
    if (p.endsWith("/")) p += "index.html";
    // The benchmark sample lives outside dashboard/ (reports/fleet-bench/); the manifest in
    // dashboard/runs/ points there, so serve that one folder too, read-only.
    const bench = resolve(repo, "reports", "fleet-bench");
    const file = p.startsWith("/reports/fleet-bench/") ? normalize(join(repo, p)) : normalize(join(root, p));
    if (!file.startsWith(root + sep) && !file.startsWith(bench + sep)) return reply(res, 403, "forbidden");
    const data = readFileSync(file);
    res.writeHead(200, { "content-type": TYPES[extname(file)] ?? "application/octet-stream", "cache-control": "no-cache" });
    res.end(data);
  } catch (e) {
    if (e.code === "ENOENT" || e.code === "EISDIR") return reply(res, 404, "not found");
    console.error(e);
    reply(res, 500, "error");
  }
});

function reply(res, code, text) {
  res.writeHead(code, { "content-type": "text/plain; charset=utf-8" });
  res.end(text);
}

server.listen(PORT, HOST, () => {
  console.log(`dashboard: http://${HOST}:${PORT}/  (live, source: ${SOURCE})`);
  console.log(`replay:    http://${HOST}:${PORT}/replay/`);
});
