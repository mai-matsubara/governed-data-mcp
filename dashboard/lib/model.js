// From events to what the dashboard shows: per-request and per-client timelines, the database's
// concurrency over time, and the summary metrics. Pure functions; works in Node and the browser.
//
// Concurrency is computed from `started` / `finished` (database work), not from `in_flight`: a run
// without fleet admission (condition A) has no slots to count, and each server's file only knows its
// own calls. `in_flight` is kept as the slots the admitting transaction saw, for the slot line.

/** Nearest-rank percentile of a list of numbers; null for an empty list. */
export function percentile(values, p) {
  if (!values.length) return null;
  const s = values.slice().sort((a, b) => a - b);
  const rank = Math.ceil((p / 100) * s.length);
  return s[Math.min(s.length, Math.max(1, rank)) - 1];
}

const TERMINAL = { finished: true, timed_out: true, rejected: true };

/**
 * @param {object} input
 * @param {object[]} input.events  v1 events from every server of one run, any order
 * @param {object[]} [input.clientMap] {request_id, client, call, attempt}
 * @param {object|null} [input.fleet] the run's fleet config, null when admission is off
 * @param {object[]} [input.marks] {ts, kind, server_id}
 * @param {string} [input.startedAt] ISO time of t = 0 (default: the first event)
 */
export function buildRun({ events, clientMap = [], fleet = null, marks = [], startedAt }) {
  const sorted = events
    .slice()
    .sort((a, b) => (a.ts < b.ts ? -1 : a.ts > b.ts ? 1 : 0) || a.server_id.localeCompare(b.server_id) || a.seq - b.seq);
  const t0 = startedAt ? Date.parse(startedAt) : sorted.length ? Date.parse(sorted[0].ts) : 0;
  const at = (ts) => Date.parse(ts) - t0;

  const killedAt = new Map();
  for (const m of marks) if (m.kind === "server_killed") killedAt.set(m.server_id, at(m.ts));

  const mapById = new Map(clientMap.map((c) => [c.request_id, c]));
  /** @type {Map<string, any>} */
  const requests = new Map();
  const req = (e) => {
    let r = requests.get(e.request_id);
    if (!r) {
      const m = mapById.get(e.request_id);
      r = {
        id: e.request_id,
        client: m ? m.client : e.request_id,
        call: m ? m.call : 0,
        attempt: m ? m.attempt : 0,
        server: e.server_id,
        team: e.team,
        priority: e.priority,
        tReq: null,
        tQueued: null,
        tAdmitted: null,
        tStart: null,
        tEnd: null,
        outcome: null, // ok | error | busy | lost
        reason: null,
        queueWait: null,
        exec: null,
        aged: false,
      };
      requests.set(e.request_id, r);
    }
    return r;
  };

  const reclaimedAt = new Map();
  let tEndAll = 0;
  for (const e of sorted) {
    const t = at(e.ts);
    tEndAll = Math.max(tEndAll, t);
    if (e.event === "slot_reclaimed") {
      reclaimedAt.set(e.request_id, t);
      continue;
    }
    const r = req(e);
    if (e.aged) r.aged = true;
    switch (e.event) {
      case "requested":
        r.tReq = t;
        break;
      case "queued":
        r.tQueued = t;
        break;
      case "admitted":
        r.tAdmitted = t;
        r.queueWait = e.queue_wait_ms;
        break;
      case "started":
        r.tStart = t;
        break;
      case "finished":
        r.tEnd = t;
        r.exec = e.exec_ms;
        r.outcome = e.reason_code === "ok" ? "ok" : "error";
        r.reason = e.reason_code;
        break;
      case "timed_out":
      case "rejected":
        r.tEnd = t;
        r.queueWait = e.queue_wait_ms;
        r.outcome = "busy";
        r.reason = e.reason_code;
        break;
    }
  }
  // A request on a killed server with no terminal event was lost with that server.
  for (const r of requests.values()) {
    if (r.tReq === null) r.tReq = r.tStart ?? r.tAdmitted ?? 0;
    const k = killedAt.get(r.server);
    if (r.outcome === null && k !== undefined && k >= r.tReq) {
      r.tEnd = k;
      r.outcome = "lost";
      r.reason = "SERVER_GONE";
    }
  }

  // Database concurrency, overall and per team, as step series.
  const deltas = [];
  for (const r of requests.values()) {
    if (r.tStart === null) continue;
    deltas.push({ t: r.tStart, d: 1, team: r.team });
    if (r.tEnd !== null) deltas.push({ t: r.tEnd, d: -1, team: r.team });
  }
  deltas.sort((a, b) => a.t - b.t || a.d - b.d); // ends before starts at the same ms
  const db = [{ t: 0, n: 0 }];
  const teamSeries = {};
  const teamNow = {};
  let n = 0;
  for (const x of deltas) {
    n += x.d;
    pushStep(db, x.t, n);
    const k = x.team ?? "(none)";
    teamNow[k] = (teamNow[k] ?? 0) + x.d;
    teamSeries[k] ??= [{ t: 0, n: 0 }];
    pushStep(teamSeries[k], x.t, teamNow[k]);
  }

  // Slots held: the queries running, plus the slots of a dead server's queries until they are
  // reclaimed (their lease ran out). Without a kill the two lines are the same.
  const held = [];
  for (const r of requests.values()) {
    if (r.outcome !== "lost" || r.tAdmitted === null) continue;
    held.push({ t: r.tEnd, d: 1 }, { t: reclaimedAt.get(r.id) ?? Math.max(tEndAll, r.tEnd), d: -1 });
  }
  held.sort((a, b) => a.t - b.t || a.d - b.d);
  const deadHeld = [{ t: 0, n: 0 }];
  let h = 0;
  for (const x of held) pushStep(deadHeld, x.t, (h += x.d));
  const times = [...new Set([...db, ...deadHeld].map((s) => s.t))].sort((a, b) => a - b);
  const slots = times.map((t) => ({ t, n: valueAt(db, t) + valueAt(deadHeld, t) }));

  // Clients and their calls
  const clients = new Map();
  for (const r of requests.values()) {
    if (!clients.has(r.client)) clients.set(r.client, { id: r.client, team: r.team, priority: r.priority, requests: [] });
    const c = clients.get(r.client);
    c.requests.push(r);
    if (r.priority === "high") c.priority = "high";
  }
  for (const c of clients.values()) c.requests.sort((a, b) => a.tReq - b.tReq || a.call - b.call || a.attempt - b.attempt);

  const duration = Math.max(tEndAll, ...[...killedAt.values()], 0);
  return { t0, duration, fleet, marks, requests, clients, db, teamSeries, slots, deadHeld };
}

function pushStep(series, t, n) {
  const last = series[series.length - 1];
  if (last.t === t) last.n = n;
  else series.push({ t, n });
}

/** Value of a step series at time t. */
export function valueAt(series, t) {
  let lo = 0;
  let hi = series.length - 1;
  if (!series.length || t < series[0].t) return 0;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (series[mid].t <= t) lo = mid;
    else hi = mid - 1;
  }
  return series[lo].n;
}

/** Highest value of a step series up to time t. */
export function peakUntil(series, t = Infinity) {
  let p = 0;
  for (const s of series) {
    if (s.t > t) break;
    p = Math.max(p, s.n);
  }
  return p;
}

/**
 * What one client is doing at time t: idle | waiting | running | done | failed.
 * A dot shows the client's latest call: done if it succeeded, failed if it ended without success.
 */
export function clientState(client, t) {
  let cur = null;
  for (const r of client.requests) {
    if (r.tReq <= t) cur = r;
    else break;
  }
  if (!cur) return "idle";
  if (cur.tEnd !== null && cur.tEnd <= t) {
    if (cur.outcome === "ok") return "done";
    if (cur.outcome === "busy" && client.requests.some((r) => r.call === cur.call && r.attempt > cur.attempt))
      return "waiting"; // a retry is coming
    return "failed";
  }
  if (cur.tStart !== null && cur.tStart <= t) return "running";
  return "waiting";
}

/** Group requests into calls (one call = its first attempt and its retries). */
function callsOf(run) {
  const calls = new Map();
  for (const r of run.requests.values()) {
    const k = `${r.client}\u0000${r.call}`;
    if (!calls.has(k)) calls.set(k, { client: r.client, priority: r.priority, urgent: false, attempts: [] });
    const c = calls.get(k);
    c.attempts.push(r);
    if (r.priority === "high") c.priority = "high";
    // "urgent": the clients registered as high priority. In a benchmark run they exist in every
    // condition (priority only applies in C), so they can be compared across conditions.
    if (r.urgent ?? r.priority === "high") c.urgent = true;
  }
  for (const c of calls.values()) c.attempts.sort((a, b) => a.attempt - b.attempt || a.tReq - b.tReq);
  return [...calls.values()];
}

/**
 * Summary of a run as of time t (default: the end).
 * - a call succeeded if one of its attempts finished ok by t;
 * - it failed if its last attempt ended without success and no retry followed
 *   (busy after the last retry, a query error such as the statement timeout, or a lost server);
 * - latency is per successful call, from its first attempt's `requested` to the `finished` that succeeded.
 */
export function summarize(run, t = Infinity, { cap = null, teamCaps = {} } = {}) {
  const calls = callsOf(run);
  let issued = 0;
  let ok = 0;
  const failed = { busy: 0, error: 0, lost: 0 };
  const latency = [];
  const latencyHigh = [];
  const latencyOthers = [];
  let highOk = 0;
  let highDone = 0;
  for (const c of calls) {
    const first = c.attempts[0];
    if (first.tReq > t) continue;
    issued++;
    const win = c.attempts.find((a) => a.outcome === "ok" && a.tEnd <= t);
    const seen = c.attempts.filter((a) => a.tReq <= t);
    const last = seen[seen.length - 1];
    const lastIsFinal = last === c.attempts[c.attempts.length - 1];
    if (win) {
      ok++;
      latency.push(win.tEnd - first.tReq);
      if (c.urgent) {
        latencyHigh.push(win.tEnd - first.tReq);
        highOk++;
        highDone++;
      } else latencyOthers.push(win.tEnd - first.tReq);
    } else if (last.tEnd !== null && last.tEnd <= t && lastIsFinal && last.outcome !== "ok") {
      failed[last.outcome] = (failed[last.outcome] ?? 0) + 1;
      if (c.urgent) highDone++;
    }
  }
  const reqs = [...run.requests.values()];
  let queueWait;
  let exec;
  if (run.attemptStats) {
    // attempt-level values that the calls do not carry (benchmark runs: events and traces)
    queueWait = run.attemptStats.queueWait.filter((x) => x.t <= t).map((x) => x.v);
    exec = run.attemptStats.exec.filter((x) => x.t <= t).map((x) => x.v);
  } else {
    queueWait = reqs.filter((r) => r.queueWait !== null && r.tEnd !== null && (r.tAdmitted ?? r.tEnd) <= t).map((r) => r.queueWait);
    exec = reqs.filter((r) => r.exec !== null && r.tEnd <= t).map((r) => r.exec);
  }
  const peak = peakUntil(run.db, t);
  const teamPeaks = {};
  for (const [team, s] of Object.entries(run.teamSeries)) teamPeaks[team] = peakUntil(s, t);
  const done = ok + failed.busy + failed.error + failed.lost;
  // busy answers that a client retried (benchmark calls carry the count)
  const busyRetried = reqs.reduce((n, r) => n + (r.busy && r.tEnd !== null && r.tEnd <= t ? r.busy : 0), 0);
  const end = Math.min(t, run.duration);
  return {
    issued,
    ok,
    failed: failed.busy + failed.error + failed.lost,
    failedBy: failed,
    busyRetried,
    successRate: done ? ok / done : null,
    throughput: end > 0 ? ok / (end / 1000) : null,
    peak,
    cap,
    overCap: cap !== null && peak > cap,
    capViolations: cap === null ? null : countAbove(run.db, cap, t),
    teamPeaks,
    teamViolations: Object.fromEntries(
      Object.entries(teamCaps).map(([team, c]) => [team, countAbove(run.teamSeries[team] ?? [], c, t)]),
    ),
    latencyP50: percentile(latency, 50),
    latencyP95: percentile(latency, 95),
    queueWaitP50: percentile(queueWait, 50),
    queueWaitP95: percentile(queueWait, 95),
    execP50: percentile(exec, 50),
    execP95: percentile(exec, 95),
    high: {
      calls: calls.filter((c) => c.urgent && c.attempts[0].tReq <= t).length,
      ok: highOk,
      done: highDone,
      latencyP95: percentile(latencyHigh, 95),
    },
    others: { latencyP95: percentile(latencyOthers, 95) },
  };
}

/** How many times a step series rose above a cap, up to t. */
export function countAbove(series, cap, t = Infinity) {
  let count = 0;
  let above = false;
  for (const s of series) {
    if (s.t > t) break;
    const now = s.n > cap;
    if (now && !above) count++;
    above = now;
  }
  return count;
}

/** Caps for a run: its own fleet config, or the reference (proposed, not enforced) for a run without one. */
export function capsFor(runEntry, manifest) {
  const f = runEntry.fleet ?? manifest.reference_fleet ?? null;
  if (!f) return { enforced: false, cap: null, teamCaps: {} };
  const teamCaps = {};
  for (const [team, v] of Object.entries(f.teams ?? {})) teamCaps[team] = v.max_concurrent_queries;
  return { enforced: !!runEntry.fleet, cap: f.max_concurrent_queries ?? null, teamCaps };
}
