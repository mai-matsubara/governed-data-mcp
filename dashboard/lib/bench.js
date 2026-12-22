// Adapter: a benchmark sample run (server/bench/fleet.ts, reports/fleet-bench/sample/<run>/) to the
// model the replay draws. JSONL v1 stays as it is; what it does not carry comes from the run's other
// files:
//
// - run.json      settings: t0, condition, N, delay, caps, killedAt, and the run's own metrics
// - calls.jsonl   what each simulated client saw, one line per call: c, team, high, s / e (first attempt
//                 to final answer, epoch ms), d (final decision), attempts, busy
// - trace-s*.jsonl  every database call as timed by the server process: {s, e, team}
// - events-s*.jsonl the admission event log (JSONL v1); condition A has none
//
// What is exact and what is matched:
// - database concurrency (overall, per team) and exec times: exact, from the traces
// - calls, success, latency (s -> e), urgent clients: exact, from calls.jsonl
// - queue waits, slots, reclaimed slots: exact, from the events
// - when a given client's call was running on the database: matched. Neither calls.jsonl nor the
//   events name the other's id, so each successful call is paired with a database interval of the
//   same team that lies inside the call and ends closest before the answer. Counts per team are
//   right either way; which dot of a team is blue at a given moment can be off.

import { buildRun, percentile, peakUntil } from "./model.js";

/**
 * @param {object} input
 * @param {object} input.run    parsed run.json
 * @param {object[]} input.calls parsed calls.jsonl
 * @param {object[][]} input.traces one array per server, parsed trace-s*.jsonl
 * @param {object[]} [input.events] v1 events from every server (none for condition A)
 * @param {object|null} [input.fleet] the run's caps as a fleet config (null when admission was off)
 * @param {{calls: object[], db: object[]}} [input.open] a run still going: the clients' calls without an
 *   answer yet ({c, team, high, s}) and the database calls not finished yet ({s, team})
 */
export function benchRun({ run, calls, traces, events = [], fleet = null, open = { calls: [], db: [] } }) {
  const t0 = run.t0;
  const rel = (ms) => ms - t0;
  const marks = [];
  const killedServer = run.killedAt ? killedServerOf(events, traces) : null;
  if (run.killedAt) {
    marks.push({
      ts: new Date(run.killedAt).toISOString(),
      kind: "server_killed",
      server_id: killedServer,
      label: `Server ${killedServer ?? ""} killed`.replace("  ", " "),
    });
  }

  if (run.sample_window?.start_ms > 0) {
    marks.push({
      ts: new Date(t0 + run.sample_window.start_ms).toISOString(),
      kind: "window_start",
      label: "Sample window starts",
    });
  }
  if (run.sample_window && run.sample_window.end_ms < run.duration) {
    marks.push({
      ts: new Date(t0 + run.sample_window.end_ms).toISOString(),
      kind: "window_end",
      label: "Sample window ends",
    });
  }

  // From the events: per-request admission timeline (queue waits, slots, reclaimed slots).
  const ev = events.length ? buildRun({ events, fleet, marks, startedAt: new Date(t0).toISOString() }) : null;

  // Database concurrency, overall and per team, from the traces.
  // (queries that ended before t0 are the servers' warm-up, not part of the run)
  const all = traces
    .flat()
    .map((x) => ({ s: rel(x.s), e: rel(x.e), team: x.team ?? "(none)", request_id: x.request_id ?? null }))
    .filter((x) => x.e >= 0);
  const openDb = open.db.map((x) => ({ s: rel(x.s), e: null, team: x.team ?? "(none)" }));
  const seen = [...all, ...openDb];
  const db = steps(seen);
  const teamSeries = {};
  for (const team of new Set(seen.map((x) => x.team))) teamSeries[team] = steps(seen.filter((x) => x.team === team));

  // Intervals to pair with calls: the admitted, finished calls of the events (B, C), else the traces (A).
  const intervals = ev
    ? [...ev.requests.values()]
        .filter((r) => r.tStart !== null && r.outcome === "ok")
        .map((r) => ({ s: r.tStart, e: r.tEnd, team: r.team ?? "(none)" }))
    : all.map((x) => ({ ...x }));
  const prioritised = run.c === "C";
  const ordered = [...calls, ...open.calls.map((c) => ({ ...c, e: Infinity, d: null, attempts: 1, busy: 0 }))]
    .map((c) => ({ ...c, s: rel(c.s), e: rel(c.e) }))
    .sort((a, b) => a.e - b.e);
  const callIndex = new Map();
  const requests = new Map();
  let matched = 0;
  let toMatch = 0;
  for (const c of ordered.slice().sort((a, b) => a.s - b.s)) {
    const k = callIndex.get(c.c) ?? 0;
    callIndex.set(c.c, k + 1);
    c.call = k;
  }
  // Exact pairing when the sample has it (calls.jsonl request_id, trace request_id): the call's final
  // attempt's database calls, from the first start to the last end. Otherwise the heuristic below.
  const traced = new Map();
  for (const x of all) {
    if (!x.request_id) continue;
    const iv = traced.get(x.request_id);
    if (iv) {
      iv.s = Math.min(iv.s, x.s);
      iv.e = Math.max(iv.e, x.e);
    } else traced.set(x.request_id, { s: x.s, e: x.e, team: x.team });
  }
  const evStart = new Map();
  if (ev) for (const r of ev.requests.values()) if (r.tStart !== null) evStart.set(r.id, { s: r.tStart, e: r.tEnd ?? r.tStart, team: r.team });
  const exact = new Map();
  for (const c of ordered) {
    if (c.d !== "allow" || !c.request_id) continue;
    const iv = traced.get(c.request_id) ?? evStart.get(c.request_id);
    if (iv) exact.set(c, iv);
  }
  const pairs = pairCalls(
    ordered.filter((c) => c.d === "allow" && !exact.has(c)),
    intervals.filter((iv) => !iv.request_id || !exact.size),
  );
  for (const [c, iv] of exact) pairs.set(c, iv);
  // Still running: which call a database call belongs to is known only with the answer, so give each to
  // the longest-waiting open call of its team. Counts per team are exact; which dot is blue may be off.
  const waiting = ordered.filter((c) => c.d === null).sort((a, b) => a.s - b.s);
  for (const iv of openDb.sort((a, b) => a.s - b.s)) {
    const i = waiting.findIndex((c) => c.team === iv.team && c.s <= iv.s + 5);
    if (i >= 0) pairs.set(waiting.splice(i, 1)[0], iv);
  }
  for (const c of ordered) {
    const ok = c.d === "allow";
    const iv = pairs.get(c) ?? null;
    if (ok) {
      toMatch++;
      if (iv) matched++;
    }
    const id = `call-${c.c}-${c.call}`;
    requests.set(id, {
      id,
      client: clientId(c.c),
      call: c.call,
      attempt: 0,
      attempts: c.attempts,
      busy: c.busy,
      server: null,
      team: c.team,
      priority: prioritised && c.high ? "high" : "low",
      urgent: !!c.high,
      tReq: c.s,
      tQueued: null,
      tAdmitted: null,
      tStart: iv ? iv.s : null,
      tEnd: c.d === null ? null : c.e,
      outcome: c.d === null ? null : ok ? "ok" : /busy/i.test(c.d) ? "busy" : "error",
      reason: c.d,
      queueWait: null,
      exec: iv && iv.e !== null ? iv.e - iv.s : null,
      aged: false,
    });
  }

  const clients = new Map();
  for (const r of requests.values()) {
    if (!clients.has(r.client)) clients.set(r.client, { id: r.client, team: r.team, priority: r.priority, urgent: r.urgent, requests: [] });
    clients.get(r.client).requests.push(r);
  }
  for (const c of clients.values()) c.requests.sort((a, b) => a.tReq - b.tReq);

  // Attempt-level stats, exact: queue waits from the events, database time from the traces.
  const queueWait = ev
    ? [...ev.requests.values()].filter((r) => r.queueWait !== null).map((r) => ({ t: r.tAdmitted ?? r.tEnd ?? 0, v: r.queueWait }))
    : [];
  const exec = all.map((x) => ({ t: x.e, v: x.e - x.s }));

  const duration = Math.max(
    0,
    ...ordered.map((c) => (c.d === null ? c.s : c.e)),
    ...openDb.map((x) => x.s),
    ...all.map((x) => x.e),
    ev ? ev.duration : 0,
  );
  const deadHeld = ev ? ev.deadHeld : [{ t: 0, n: 0 }];
  const slots = ev && peakUntil(deadHeld) > 0 ? mergeSum(db, deadHeld) : db;
  return {
    t0,
    duration,
    fleet,
    marks,
    requests,
    clients,
    db,
    teamSeries,
    slots,
    deadHeld,
    attemptStats: { queueWait, exec, admission: !!ev },
    matching: { matched, of: toMatch, exact: exact.size },
  };
}

function clientId(n) {
  return `c${String(n).padStart(3, "0")}`;
}

/**
 * Pair successful calls with database intervals of the same team that lie inside the call. Pairs are
 * taken greedily by the gap between the interval's end and the call's answer, smallest first, so a
 * call whose answer came late does not take the interval of one that ended just before it.
 */
function pairCalls(calls, intervals) {
  const slack = 5; // ms; the clients and the servers run on one machine
  const cand = [];
  const byTeam = new Map();
  for (const iv of intervals) {
    if (!byTeam.has(iv.team)) byTeam.set(iv.team, []);
    byTeam.get(iv.team).push(iv);
  }
  for (const c of calls) {
    for (const iv of byTeam.get(c.team) ?? []) {
      if (iv.s >= c.s - slack && iv.e <= c.e + slack) cand.push({ c, iv, gap: Math.abs(c.e - iv.e) });
    }
  }
  cand.sort((a, b) => a.gap - b.gap);
  const pairs = new Map(); // call -> interval
  const owner = new Map(); // interval -> call
  for (const { c, iv } of cand) {
    if (pairs.has(c) || owner.has(iv)) continue;
    pairs.set(c, iv);
    owner.set(iv, c);
  }
  // Calls left without one: find an augmenting path (re-pair other calls) so that as many calls as
  // possible get an interval that lies inside them.
  const options = new Map();
  for (const { c, iv } of cand) {
    if (!options.has(c)) options.set(c, []);
    options.get(c).push(iv);
  }
  const augment = (c, seen) => {
    for (const iv of options.get(c) ?? []) {
      if (seen.has(iv)) continue;
      seen.add(iv);
      const other = owner.get(iv);
      if (other === undefined || augment(other, seen)) {
        pairs.set(c, iv);
        owner.set(iv, c);
        return true;
      }
    }
    return false;
  };
  for (const c of calls) if (!pairs.has(c)) augment(c, new Set());
  return pairs;
}

function steps(intervals) {
  const d = [];
  for (const x of intervals) {
    d.push({ t: x.s, d: 1 });
    if (x.e !== null) d.push({ t: x.e, d: -1 }); // null: still running
  }
  d.sort((a, b) => a.t - b.t || a.d - b.d);
  const out = [{ t: 0, n: 0 }];
  let n = 0;
  for (const x of d) {
    n += x.d;
    const last = out[out.length - 1];
    if (last.t === x.t) last.n = n;
    else out.push({ t: x.t, n });
  }
  return out;
}

function mergeSum(a, b) {
  const at = (s, t) => {
    let v = 0;
    for (const x of s) {
      if (x.t > t) break;
      v = x.n;
    }
    return v;
  };
  const times = [...new Set([...a, ...b].map((x) => x.t))].sort((x, y) => x - y);
  return times.map((t) => ({ t, n: at(a, t) + at(b, t) }));
}

/** The killed server: the one named by `slot_reclaimed`, else the one whose trace ends first. */
function killedServerOf(events, traces) {
  const r = events.find((e) => e.event === "slot_reclaimed");
  if (r) return r.server_id;
  let best = null;
  traces.forEach((t, i) => {
    const last = Math.max(0, ...t.map((x) => x.e));
    if (best === null || last < best.last) best = { i, last };
  });
  return best ? `s${best.i}` : null;
}

/** Percentile helper re-exported for the manifest builder's checks. */
export { percentile };
