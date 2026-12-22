import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { benchRun } from "../lib/bench.js";
import { clientState, summarize, valueAt } from "../lib/model.js";
import { checkFileOrder, parseJsonl } from "../lib/schema.js";

const here = dirname(fileURLToPath(import.meta.url));
const bench = join(here, "..", "..", "reports", "fleet-bench");
const sample = join(bench, "sample");
const sampleReal = join(bench, "sample-real");
const jsonl = (p) =>
  readFileSync(p, "utf8")
    .split("\n")
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l));

function load(name, root = sample) {
  const dir = join(root, name);
  const run = JSON.parse(readFileSync(join(dir, "run.json"), "utf8"));
  const files = readdirSync(dir);
  const traces = files.filter((f) => f.startsWith("trace-")).sort().map((f) => jsonl(join(dir, f)));
  const events = files.filter((f) => f.startsWith("events-")).sort().flatMap((f) => parseJsonl(readFileSync(join(dir, f), "utf8")).events);
  const fleet = run.c === "A" ? null : { max_concurrent_queries: run.caps.global, teams: {} };
  return { run, model: benchRun({ run, calls: jsonl(join(dir, "calls.jsonl")), traces, events, fleet }) };
}

// A hand-made run: two clients, one team; condition A (no events), so intervals come from the traces.
test("adapter: calls give clients and latency, traces give concurrency, calls are paired with intervals", () => {
  const t0 = 1_000_000;
  const run = { t0, c: "A", killedAt: null };
  const calls = [
    { c: 0, team: "finance", high: false, s: t0 + 0, e: t0 + 250, d: "allow", attempts: 1, busy: 0 },
    { c: 1, team: "finance", high: true, s: t0 + 10, e: t0 + 300, d: "allow", attempts: 2, busy: 1 },
    { c: 0, team: "finance", high: false, s: t0 + 260, e: t0 + 520, d: "allow", attempts: 1, busy: 0 },
  ];
  // the second interval ends after the first call's answer: it must go to client 1
  const traces = [[{ s: t0 + 20, e: t0 + 240, team: "finance" }, { s: t0 + 60, e: t0 + 290, team: "finance" }], [{ s: t0 + 270, e: t0 + 500, team: "finance" }], [{ s: t0 - 3000, e: t0 - 2800, team: "finance" }]];
  const m = benchRun({ run, calls, traces });
  assert.equal(m.matching.matched, 3);
  assert.equal(valueAt(m.db, 100), 2);
  assert.equal(valueAt(m.db, 295), 1);
  assert.equal(valueAt(m.db, -2900), 0, "warm-up before t0 is not part of the run");
  const c1 = m.clients.get("c001");
  assert.equal(clientState(c1, 30), "waiting");
  assert.equal(clientState(c1, 100), "running");
  assert.equal(clientState(c1, 301), "done");
  assert.equal(c1.priority, "low", "priority applies in condition C only");
  const s = summarize(m);
  assert.equal(s.issued, 3);
  assert.equal(s.ok, 3);
  assert.equal(s.latencyP95, 290);
  assert.equal(s.high.calls, 1, "urgent clients are grouped in every condition");
  assert.equal(s.busyRetried, 1);
  assert.equal(s.execP95, 230);
});

const has = existsSync(join(sample, "C-n50", "run.json"));

test("the benchmark sample: event logs are valid v1", { skip: !has && "no sample" }, () => {
  for (const name of readdirSync(sample)) {
    for (const f of readdirSync(join(sample, name)).filter((x) => x.startsWith("events-"))) {
      const { events, errors } = parseJsonl(readFileSync(join(sample, name, f), "utf8"));
      assert.deepEqual(errors, [], `${name}/${f}`);
      assert.deepEqual(checkFileOrder(events), [], `${name}/${f}`);
    }
  }
});

test("the benchmark sample: the dashboard's numbers agree with run.json", { skip: !has && "no sample" }, () => {
  for (const name of ["A-n50", "B-n50", "C-n50", "B-n50-kill"]) {
    const { run, model } = load(name);
    const s = summarize(model);
    const m = run.metrics;
    assert.equal(s.issued, m.calls, `${name} calls`);
    assert.equal(s.successRate, m.success_rate, `${name} success`);
    assert.equal(s.peak, m.peak_global, `${name} peak`);
    // percentiles: run.json uses index floor(p·n), the dashboard nearest rank; allow one rank apart
    assert.ok(Math.abs(s.latencyP95 - m.completion_p95) <= 2, `${name} completion p95 ${s.latencyP95} vs ${m.completion_p95}`);
    assert.equal(model.matching.matched, model.matching.of, `${name}: every call paired with a database interval`);
  }
  const kill = load("B-n50-kill").model;
  assert.equal(kill.marks[0].kind, "server_killed");
  const k = Date.parse(kill.marks[0].ts) - kill.t0;
  assert.ok(valueAt(kill.slots, k + 100) > valueAt(kill.db, k + 100), "a dead server's slots are held after the kill");
});

const hasReal = existsSync(join(sampleReal, "C-n100", "run.json"));

test("the real-backend sample: every call is paired by request_id, the window matches run.json", { skip: !hasReal && "no sample-real" }, () => {
  for (const name of readdirSync(sampleReal).filter((n) => existsSync(join(sampleReal, n, "run.json")))) {
    for (const f of readdirSync(join(sampleReal, name)).filter((x) => x.startsWith("events-"))) {
      const { events, errors } = parseJsonl(readFileSync(join(sampleReal, name, f), "utf8"));
      assert.deepEqual(errors, [], `${name}/${f}`);
      assert.deepEqual(checkFileOrder(events), [], `${name}/${f}`);
    }
    const { run, model } = load(name, sampleReal);
    const s = summarize(model);
    assert.equal(model.matching.exact, model.matching.of, `${name}: every call paired by request_id`);
    assert.equal(model.matching.matched, model.matching.of, `${name}: every call paired`);
    if (run.sample_window?.kept) assert.equal(s.issued, run.sample_window.kept.calls, `${name}: calls kept in the window`);
    const w = run.sample_window;
    if (w?.start_ms > 0) assert.ok(model.marks.some((m) => m.kind === "window_start"), `${name}: window start marked`);
    if (w && w.end_ms < run.duration) assert.ok(model.marks.some((m) => m.kind === "window_end"), `${name}: window end marked`);
  }
});

test("adapter: a run still going counts open database calls and keeps unanswered calls open", () => {
  const t0 = 1_000_000;
  const model = benchRun({
    run: { t0, c: "A", killedAt: null },
    calls: [{ c: 0, team: "finance", high: false, s: t0, e: t0 + 100, d: "allow", attempts: 1, busy: 0 }],
    traces: [[{ s: t0 + 10, e: t0 + 90, team: "finance" }]],
    open: {
      calls: [{ c: 0, team: "finance", high: false, s: t0 + 100 }, { c: 1, team: "finance", high: true, s: t0 + 50 }, { c: 2, team: "support", high: false, s: t0 + 60 }],
      db: [{ s: t0 + 70, team: "finance" }],
    },
  });
  assert.equal(valueAt(model.db, 80), 2);
  assert.equal(valueAt(model.db, 5000), 1); // still running
  const at = (c) => clientState(model.clients.get(c), 200);
  assert.deepEqual(["c000", "c001", "c002"].map(at), ["waiting", "running", "waiting"]);
  const s = summarize(model, 200);
  assert.deepEqual([s.issued, s.ok, s.failed], [4, 1, 0]);
  assert.equal(model.attemptStats.exec.length, 1);
});
