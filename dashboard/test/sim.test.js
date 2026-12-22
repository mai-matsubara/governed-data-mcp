import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { simulate } from "../lib/sim.js";
import { buildRun, peakUntil, summarize } from "../lib/model.js";
import { checkFileOrder, parseJsonl, validateEvent } from "../lib/schema.js";

const here = dirname(fileURLToPath(import.meta.url));
const modelOf = (sim) =>
  buildRun({
    events: sim.events.map((e) => e.line),
    clientMap: sim.clientLines.map((c) => c.line),
    fleet: sim.fleet,
    marks: sim.marks,
    startedAt: sim.startedAt,
  });

test("schema rejects what v1 does not allow", () => {
  const ok = simulate({ condition: "C", clients: 5, callsPerClient: 1 }).events[0].line;
  assert.deepEqual(validateEvent(ok), []);
  const { team_in_flight: _drop, ...missing } = ok;
  assert.match(validateEvent(missing).join(), /missing field team_in_flight/);
  assert.match(validateEvent({ ...ok, extra: 1 }).join(), /unknown field extra/);
  assert.match(validateEvent({ ...ok, event: "exploded" }).join(), /event must be one of/);
  assert.match(validateEvent({ ...ok, ts: "2026-01-01T00:00:00Z" }).join(), /milliseconds/);
  assert.match(validateEvent({ ...ok, event: "finished" }).join(), /exec_ms is required/);
  assert.match(validateEvent({ ...ok, event: "timed_out", queue_wait_ms: 2000 }).join(), /reason_code on timed_out/);
  assert.deepEqual(validateEvent({ ...ok, event: "queued", reason_code: "TEAM_BUSY" }), []);
  assert.match(validateEvent({ ...ok, event: "queued", reason_code: "ok" }).join(), /reason_code on queued/);
  assert.match(validateEvent({ ...ok, priority: "high", aged: true }).join(), /aged applies to low/);
  assert.deepEqual(validateEvent(null), ["not a JSON object"]);
});

test("the simulation is deterministic for a seed", () => {
  const a = simulate({ condition: "C", seed: 3, clients: 30 });
  const b = simulate({ condition: "C", seed: 3, clients: 30 });
  assert.deepEqual(a.events, b.events);
  const c = simulate({ condition: "C", seed: 4, clients: 30 });
  assert.notDeepEqual(a.events, c.events);
});

test("every simulated line is valid v1 and each server's file is in order", () => {
  for (const condition of ["A", "B", "C"]) {
    const sim = simulate({ condition, seed: 1, clients: 60, kill: { server: "s2", atMs: 1500 } });
    const perFile = new Map();
    for (const e of sim.events) {
      assert.deepEqual(validateEvent(e.line), [], JSON.stringify(e.line));
      if (!perFile.has(e.file)) perFile.set(e.file, []);
      perFile.get(e.file).push(e.line);
    }
    for (const lines of perFile.values()) assert.deepEqual(checkFileOrder(lines), []);
  }
});

test("with admission the caps hold; without it the burst exceeds them", () => {
  for (const condition of ["B", "C"]) {
    const run = modelOf(simulate({ condition, seed: 2, clients: 100 }));
    const s = summarize(run, Infinity, { cap: 10, teamCaps: { finance: 4, analytics: 3, support: 3 } });
    assert.equal(s.capViolations, 0, condition);
    assert.deepEqual(s.teamViolations, { finance: 0, analytics: 0, support: 0 }, condition);
    assert.equal(s.peak, 10, condition);
  }
  const a = modelOf(simulate({ condition: "A", seed: 2, clients: 100 }));
  assert.ok(peakUntil(a.db) > 50);
});

test("a killed server's slots come back after the lease", () => {
  const sim = simulate({ condition: "C", seed: 5, clients: 60, kill: { server: "s2", atMs: 1000 } });
  const reclaimed = sim.events.filter((e) => e.line.event === "slot_reclaimed");
  assert.ok(reclaimed.length > 0);
  for (const e of reclaimed) {
    assert.equal(e.line.server_id, "s2");
    assert.ok(e.t <= 1000 + sim.fleet.lease_ms, `reclaimed at ${e.t}`);
    assert.notEqual(e.file, "s2", "written by a server that is still alive");
  }
  assert.ok(sim.events.every((e) => e.file !== "s2" || e.t <= 1000), "the dead server writes nothing more");
});

test("the committed fixtures are valid and say they are synthetic", () => {
  const dir = join(here, "..", "fixtures", "synthetic");
  const m = JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8"));
  assert.equal(m.synthetic, true);
  assert.match(m.note, /Synthetic fixture/);
  for (const run of m.runs) {
    assert.ok(run.backend?.description, `${run.id} names its backend`);
    assert.ok(run.client_policy?.description, `${run.id} names its clients`);
    for (const p of run.events) {
      const { events, errors } = parseJsonl(readFileSync(join(dir, p), "utf8"));
      assert.deepEqual(errors, [], p);
      assert.ok(events.length > 0, p);
    }
  }
});
