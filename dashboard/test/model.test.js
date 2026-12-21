import { test } from "node:test";
import assert from "node:assert/strict";
import { buildRun, clientState, countAbove, percentile, summarize, valueAt } from "../lib/model.js";
import { validateEvent } from "../lib/schema.js";

const T0 = Date.parse("2026-01-01T00:00:00.000Z");
let seq = 0;
/** A v1 event at t ms after T0. */
function ev(t, event, request_id, extra = {}) {
  return {
    v: 1,
    ts: new Date(T0 + t).toISOString(),
    run_id: "test",
    server_id: "s1",
    seq: ++seq,
    event,
    request_id,
    agent_id: "finance-agent-2",
    team: "finance",
    priority: "low",
    aged: false,
    reason_code: null,
    queue_wait_ms: null,
    exec_ms: null,
    in_flight: null,
    team_in_flight: null,
    ...extra,
  };
}

// Client c1: one call, admitted at once, 200 ms.
// Client c2: one call; first attempt times out after 2 s, the retry succeeds.
// Client c3: one call; the only attempt times out (no retry left).
// Client c4 (high): one call, 100 ms, overlapping c1.
const events = [
  ev(0, "requested", "Q1"),
  ev(0, "admitted", "Q1", { queue_wait_ms: 0, in_flight: 1, team_in_flight: 1 }),
  ev(0, "started", "Q1"),
  ev(10, "requested", "Q4", { priority: "high", agent_id: "finance-agent-1" }),
  ev(10, "admitted", "Q4", { priority: "high", agent_id: "finance-agent-1", queue_wait_ms: 0, in_flight: 2, team_in_flight: 2 }),
  ev(10, "started", "Q4", { priority: "high", agent_id: "finance-agent-1" }),
  ev(0, "requested", "Q2"),
  ev(0, "queued", "Q2"),
  ev(0, "requested", "Q3"),
  ev(0, "queued", "Q3"),
  ev(110, "finished", "Q4", { priority: "high", agent_id: "finance-agent-1", reason_code: "ok", exec_ms: 100, in_flight: 1, team_in_flight: 1 }),
  ev(200, "finished", "Q1", { reason_code: "ok", exec_ms: 200, in_flight: 0, team_in_flight: 0 }),
  ev(2000, "timed_out", "Q2", { reason_code: "TEAM_BUSY", queue_wait_ms: 2000 }),
  ev(2000, "timed_out", "Q3", { reason_code: "FLEET_BUSY", queue_wait_ms: 2000 }),
  ev(3000, "requested", "Q5"),
  ev(3000, "admitted", "Q5", { queue_wait_ms: 0, in_flight: 1, team_in_flight: 1 }),
  ev(3000, "started", "Q5"),
  ev(3300, "finished", "Q5", { reason_code: "ok", exec_ms: 300, in_flight: 0, team_in_flight: 0 }),
];
const clientMap = [
  { request_id: "Q1", client: "c1", call: 0, attempt: 0 },
  { request_id: "Q2", client: "c2", call: 0, attempt: 0 },
  { request_id: "Q5", client: "c2", call: 0, attempt: 1 },
  { request_id: "Q3", client: "c3", call: 0, attempt: 0 },
  { request_id: "Q4", client: "c4", call: 0, attempt: 0 },
];

test("the hand-built events are valid v1", () => {
  for (const e of events) assert.deepEqual(validateEvent(e), [], `${e.event} ${e.request_id}`);
});

test("percentile is nearest-rank", () => {
  assert.equal(percentile([], 50), null);
  assert.equal(percentile([5], 95), 5);
  assert.equal(percentile([1, 2, 3, 4], 50), 2);
  assert.equal(percentile([4, 3, 2, 1], 75), 3);
  const hundred = Array.from({ length: 100 }, (_, i) => i + 1);
  assert.equal(percentile(hundred, 95), 95);
  assert.equal(percentile(hundred, 100), 100);
});

test("summary counts calls, not attempts, and latency includes the retry", () => {
  const run = buildRun({ events, clientMap, startedAt: "2026-01-01T00:00:00.000Z" });
  const s = summarize(run, Infinity, { cap: 1, teamCaps: { finance: 1 } });
  assert.equal(s.issued, 4);
  assert.equal(s.ok, 3);
  assert.equal(s.failed, 1);
  assert.deepEqual(s.failedBy, { busy: 1, error: 0, lost: 0 });
  assert.equal(s.successRate, 0.75);
  // latencies of successful calls: c4 100 ms, c1 200 ms, c2 3300 ms (from its first attempt)
  assert.equal(s.latencyP50, 200);
  assert.equal(s.latencyP95, 3300);
  assert.equal(s.execP50, 200);
  assert.equal(s.execP95, 300);
  assert.equal(s.queueWaitP95, 2000);
  assert.equal(s.peak, 2);
  assert.equal(s.overCap, true);
  assert.equal(s.capViolations, 1);
  assert.deepEqual(s.teamViolations, { finance: 1 });
  assert.equal(s.high.calls, 1);
  assert.equal(s.high.ok, 1);
  assert.equal(s.high.latencyP95, 100);
});

test("summary as of a time only counts what had happened", () => {
  const run = buildRun({ events, clientMap });
  const s = summarize(run, 1000);
  assert.equal(s.ok, 2);
  assert.equal(s.failed, 0);
  const s2 = summarize(run, 2500);
  assert.equal(s2.failed, 1, "c3 failed at 2 s; c2 is waiting for its retry");
  assert.equal(s2.ok, 2);
});

test("database concurrency comes from started and finished", () => {
  const run = buildRun({ events, clientMap });
  assert.equal(valueAt(run.db, 5), 1);
  assert.equal(valueAt(run.db, 50), 2);
  assert.equal(valueAt(run.db, 150), 1);
  assert.equal(valueAt(run.db, 250), 0);
  assert.equal(valueAt(run.teamSeries.finance, 50), 2);
  assert.equal(countAbove(run.db, 1), 1);
  assert.equal(countAbove(run.db, 2), 0);
});

test("a client's dot follows its latest call", () => {
  const run = buildRun({ events, clientMap });
  const c2 = run.clients.get("c2");
  const c3 = run.clients.get("c3");
  assert.equal(clientState(c2, 100), "waiting");
  assert.equal(clientState(c2, 2500), "waiting", "busy with a retry to come");
  assert.equal(clientState(c2, 3100), "running");
  assert.equal(clientState(c2, 4000), "done");
  assert.equal(clientState(c3, 2500), "failed");
  assert.equal(clientState(run.clients.get("c1"), -1), "idle");
});

test("without a client map, each request is its own call", () => {
  const run = buildRun({ events });
  const s = summarize(run);
  assert.equal(s.issued, 5);
  assert.equal(s.ok, 3);
  assert.equal(s.failed, 2);
});

test("a request on a killed server ends as lost at the kill", () => {
  const evs = [
    ev(0, "requested", "K1"),
    ev(0, "admitted", "K1", { queue_wait_ms: 0, in_flight: 1, team_in_flight: 1 }),
    ev(0, "started", "K1"),
    ev(15000, "slot_reclaimed", "K1", { server_id: "s2", reason_code: "LEASE_EXPIRED", in_flight: 0, team_in_flight: 0 }),
  ];
  const run = buildRun({
    events: evs,
    marks: [{ ts: new Date(T0 + 500).toISOString(), kind: "server_killed", server_id: "s1" }],
  });
  const s = summarize(run);
  assert.deepEqual(s.failedBy, { busy: 0, error: 0, lost: 1 });
  assert.equal(valueAt(run.db, 600), 0, "its query no longer runs");
  assert.equal(valueAt(run.slots, 600), 1, "but its slot is held until the lease runs out");
  assert.equal(valueAt(run.slots, 15000), 0);
});
