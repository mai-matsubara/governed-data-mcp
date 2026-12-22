#!/usr/bin/env node
// Build the replay's manifest from benchmark sample runs (reports/fleet-bench/sample/<run>/), and check
// that what the dashboard computes from the raw files agrees with the metrics the benchmark wrote.
//
//   node dashboard/bench/build-manifest.mjs [--out dashboard/runs/manifest.json]
//
// Reads reports/fleet-bench/sample-real/ (real backend, N = 100: the default preset) and
// reports/fleet-bench/sample/ (delay backend, N = 50: a secondary preset), whichever exist.
//
// The manifest points at the sample files where they are (paths relative to the manifest); nothing is
// copied. The setup sentence and the acceptance criteria that were not met are read from the
// benchmark's summary.md next to the sample folder, so the page states them as the benchmark does.

import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { benchRun } from "../lib/bench.js";
import { MANIFEST_FORMAT } from "../lib/manifest.js";
import { summarize } from "../lib/model.js";
import { checkFileOrder, parseJsonl } from "../lib/schema.js";

const here = dirname(fileURLToPath(import.meta.url));
const repo = resolve(here, "..", "..");
const args = Object.fromEntries(
  process.argv.slice(2).reduce((acc, a, i, all) => (a.startsWith("--") ? [...acc, [a.slice(2), all[i + 1]]] : acc), []),
);
const bench = join(repo, "reports", "fleet-bench");
const out = resolve(args.out ?? join(repo, "dashboard", "runs", "manifest.json"));
const summaryPath = join(bench, "summary.md");
const PRESETS = [
  {
    id: "real-n100",
    dir: "sample-real",
    label: "Real backend, N = 100",
    pair: ["A-n100", "C-n100"],
    note: null,
  },
  {
    id: "delay-n50",
    dir: "sample",
    label: "Delay backend, N = 50",
    pair: ["A-n50", "C-n50"],
    note:
      "This preset shows only how many queries reach the database at once: with a fixed delay a query takes the same time " +
      "however many run, so it hides the slowdown that the real-backend runs show, and the side without a limit looks faster.",
  },
].filter((p) => existsSync(join(bench, p.dir)));

const LABELS = {
  A: "No fleet limit",
  B: "Fleet admission: global and team caps",
  C: "Fleet admission: caps and two priorities",
};
const ORDER = ["A-n100", "C-n100", "B-n100", "B-n100-kill", "A-n50", "C-n50", "B-n50", "B-n50-kill"];

const jsonl = (p) =>
  readFileSync(p, "utf8")
    .split("\n")
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l));

// ---- what the benchmark says about itself (summary.md) ----
const summary = existsSync(summaryPath) ? readFileSync(summaryPath, "utf8") : "";
const setupLine = summary.split("\n").find((l) => /processes sharing/.test(l)) ?? "";
// backend descriptions, as the summary's section headings word them
const heading = (re) => summary.split("\n").find((l) => l.startsWith("## ") && re.test(l))?.slice(3).trim() ?? null;
const realBackend = heading(/^## Real backend/);
const delayBackend = heading(/^## Delay backend/);
const setup = setupLine.split(";")[0].replace(/`/g, "").trim(); // "Three gdm serve-http processes sharing Postgres state"
const retries = Number(summary.match(/retrying `?busy`? up to (\d+) times/)?.[1] ?? NaN);
const findings = [];
for (const line of summary.split("\n")) {
  const cells = line.split("|").map((c) => c.trim());
  if (cells.length >= 5 && cells[3] === "**no**") findings.push({ criterion: cells[1], measured: cells[2] });
}

// ---- runs ----
const dirs = [];
for (const p of PRESETS) {
  const sample = join(bench, p.dir);
  const names = readdirSync(sample, { withFileTypes: true })
    .filter((d) => d.isDirectory() && existsSync(join(sample, d.name, "run.json")))
    .map((d) => d.name)
    .sort((a, b) => (ORDER.indexOf(a) + 1 || 99) - (ORDER.indexOf(b) + 1 || 99) || a.localeCompare(b));
  p.runs = names;
  for (const name of names) dirs.push({ name, dir: join(sample, name), preset: p.id });
}

const manifestDir = dirname(out);
const runs = [];
let problems = 0;
for (const { name, dir, preset } of dirs) {
  const run = JSON.parse(readFileSync(join(dir, "run.json"), "utf8"));
  const files = readdirSync(dir);
  const traces = files.filter((f) => /^trace-s\d+\.jsonl$/.test(f)).sort();
  const events = files.filter((f) => /^events-s\d+\.jsonl$/.test(f)).sort();
  const servers = traces.map((f) => f.match(/trace-(s\d+)/)[1]);
  const fleet =
    run.c === "A"
      ? null
      : {
          max_concurrent_queries: run.caps.global,
          teams: Object.fromEntries(Object.entries(run.caps.teams).map(([t, c]) => [t, { max_concurrent_queries: c }])),
        };

  // validate the event logs
  const evs = [];
  for (const f of events) {
    const { events: e, errors } = parseJsonl(readFileSync(join(dir, f), "utf8"));
    const order = checkFileOrder(e);
    problems += errors.length + order.length;
    for (const x of errors.slice(0, 3)) console.error(`${name}/${f}:${x.line}: ${x.errors.join("; ")}`);
    evs.push(...e);
  }

  // recompute and compare with the benchmark's own metrics
  const model = benchRun({ run, calls: jsonl(join(dir, "calls.jsonl")), traces: traces.map((f) => jsonl(join(dir, f))), events: evs, fleet });
  const s = summarize(model);
  const m = run.metrics;
  const w = run.sample_window;
  // A trimmed sample keeps only the calls that started in the window; run.json's metrics are of the whole
  // run, so then only the kept count can be compared.
  const checks = w
    ? [["calls kept", s.issued, w.kept?.calls]]
    : [
        ["calls", s.issued, m.calls],
        ["success", s.successRate, m.success_rate],
        ["peak", s.peak, m.peak_global],
        ["completion p95", s.latencyP95, m.completion_p95],
        ["high completion p95", s.high.latencyP95, m.high_completion_p95],
      ];
  const off = checks.filter(([, a, b]) => b !== undefined && b !== null && a !== b);
  console.log(
    `${name}: ${checks.map(([k, a, b]) => `${k} ${a}${a === b ? "" : ` (run.json ${b})`}`).join(", ")}; ` +
      `calls paired with a database interval ${model.matching.matched}/${model.matching.of} (${model.matching.exact} by request_id)`,
  );
  // run.json's percentiles take index floor(p·n); the dashboard uses nearest rank, so a p95 can differ by one rank
  if (off.length) console.warn(`  differs from run.json: ${off.map(([k]) => k).join(", ")}`);

  const rel = (f) => relative(manifestDir, join(dir, f)).split("\\").join("/");
  const killedAt = run.killedAt ? (run.killedAt - run.t0) / 1000 : null;
  runs.push({
    id: name,
    label: `${LABELS[run.c] ?? run.c}${run.kill ? `, one server killed at ${killedAt} s` : ""}`,
    preset,
    window: w ? { start_ms: w.start_ms, end_ms: w.end_ms, run_ms: run.duration, note: w.note } : null,
    condition: run.c,
    run_id: run.run_id,
    started_at: new Date(run.t0).toISOString(),
    clients: run.n,
    servers,
    source: "bench",
    measured: true,
    client_policy: {
      kind: "simulated",
      description: `simulated clients (no model) in a closed loop${Number.isFinite(retries) ? `, retrying busy up to ${retries} times` : ""}`,
      duration_ms: run.duration,
      max_retries: Number.isFinite(retries) ? retries : null,
    },
    backend: {
      kind: run.delay ? "delay" : "real",
      description: run.delay
        ? (delayBackend ?? `Delay backend: every database call takes ${run.delay} ms more`)
        : (realBackend ?? "Real backend, no injected delay"),
      delay_ms: run.delay ?? 0,
    },
    setup,
    fleet,
    run_json: rel("run.json"),
    calls: rel("calls.jsonl"),
    traces: traces.map(rel),
    events: events.map(rel),
    marks: [],
    metrics: run.metrics,
  });
}

const servers = Math.max(...runs.map((r) => r.servers.length));
// The priority criterion (high-priority completion p95, C vs B, <= 50 %), checked again on each preset's
// own single runs, so the page can say what these runs show rather than only the acceptance runs.
const presetFindings = [];
for (const p of PRESETS) {
  const c = runs.find((r) => r.preset === p.id && r.condition === "C" && !/kill/.test(r.id));
  const b = runs.find((r) => r.preset === p.id && r.condition === "B" && !/kill/.test(r.id));
  const hc = c?.metrics?.high_completion_p95;
  const hb = b?.metrics?.high_completion_p95;
  if (!hc || !hb) continue;
  const ratio = Math.round((hc / hb) * 100);
  presetFindings.push({
    preset: p.id,
    criterion: `high-priority completion p95, ${c.id} vs ${b.id} (one run each, whole run): ≤ 50 %`,
    measured: `${hc} vs ${hb} ms (${ratio} %)`,
    met: ratio <= 50,
  });
}

const manifest = {
  format: MANIFEST_FORMAT,
  title: "The same burst, with and without fleet admission",
  synthetic: false,
  badge: `Measured: ${servers} local server processes, shared Postgres state`,
  note: `${setup}. Sample runs from ${relative(repo, bench)}/, written by server/bench/fleet.ts.`,
  findings_source: relative(repo, summaryPath),
  findings,
  preset_findings: presetFindings,
  reference_fleet: runs.find((r) => r.fleet)?.fleet ?? null,
  presets: PRESETS.map(({ id, label, pair, note, runs: ids }) => ({ id, label, pair, note, runs: ids })),
  default_pair: PRESETS[0]?.pair ?? [],
  runs,
};
mkdirSync(manifestDir, { recursive: true });
writeFileSync(out, JSON.stringify(manifest, null, 2) + "\n");
console.log(`wrote ${relative(repo, out)} (${runs.length} runs, ${findings.length} criteria not met, ${problems} schema problems)`);
process.exit(problems ? 1 : 0);
