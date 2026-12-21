// A seeded, deterministic simulation of a burst of clients against a shared database, through
// several servers, with or without fleet admission (ADR 0014). It writes the event log the servers
// will write (JSONL v1), so the dashboard can be built and tested before real runs exist.
//
// This is a model, not a measurement. The database is a processor-sharing stand-in whose per-query
// speed falls once more queries run than it has capacity for (contention); the numbers it produces
// are illustrations of the mechanism, and every manifest written from it says so.

export const DEFAULT_FLEET = Object.freeze({
  max_concurrent_queries: 10,
  max_wait_ms: 2000,
  retry_after_ms: 1000,
  lease_ms: 15000,
  low_priority_aging_ms: 1000,
  teams: {
    finance: { max_concurrent_queries: 4 },
    analytics: { max_concurrent_queries: 3 },
    support: { max_concurrent_queries: 3 },
  },
});

export const DEFAULT_DB = Object.freeze({
  base_exec_ms: 200, // solo execution time per query (the delay stand-in)
  capacity: 10, // queries the database can run at full speed at once
  contention: 0.15, // extra slowdown per query over capacity, relative to capacity
  query_timeout_ms: 5000, // statement timeout: a query running this long ends with an error
});

const TEAM_SHARES = [
  ["finance", 0.4],
  ["analytics", 0.3],
  ["support", 0.3],
];

/** mulberry32: small, fast, seedable. */
export function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * @param {object} o
 * @param {"A"|"B"|"C"} o.condition A: no fleet limit; B: global and team caps; C: B plus priorities
 * @param {number} [o.seed]
 * @param {number} [o.clients]
 * @param {number} [o.servers]
 * @param {number} [o.callsPerClient]
 * @param {number} [o.maxRetries]
 * @param {number} [o.highShare] share of clients on a high-priority agent (used in C only)
 * @param {object} [o.fleet]
 * @param {object} [o.db]
 * @param {{server: string, atMs: number}} [o.kill]
 * @param {string} [o.startedAt] ISO time of t = 0
 * @param {string} [o.runId]
 */
export function simulate(o) {
  const condition = o.condition;
  const seed = o.seed ?? 1;
  const nClients = o.clients ?? 100;
  const nServers = o.servers ?? 3;
  const callsPerClient = o.callsPerClient ?? 3;
  const maxRetries = o.maxRetries ?? 3;
  const highShare = o.highShare ?? 0.2;
  const fleet = condition === "A" ? null : (o.fleet ?? DEFAULT_FLEET);
  const db = { ...DEFAULT_DB, ...(o.db ?? {}) };
  const t0 = Date.parse(o.startedAt ?? "2026-01-01T00:00:00.000Z");
  const runId = o.runId ?? `synthetic-${condition}-${seed}`;
  const usePriority = condition === "C";
  const r = rng(seed);

  const servers = Array.from({ length: nServers }, (_, i) => `s${i + 1}`);
  const alive = new Set(servers);
  const seq = Object.fromEntries(servers.map((s) => [s, 0]));
  const reqCounter = Object.fromEntries(servers.map((s) => [s, 0]));

  /** @type {{file: string, t: number, line: object}[]} */
  const events = [];
  /** @type {{t: number, line: object}[]} */
  const clientLines = [];
  const marks = [];

  // Clients: team by share (shuffled so teams interleave on the grid), agent within the team.
  const teams = [];
  for (const [team, share] of TEAM_SHARES) {
    for (let i = 0; i < Math.round(share * nClients); i++) teams.push(team);
  }
  while (teams.length < nClients) teams.push(TEAM_SHARES[0][0]);
  teams.length = nClients;
  for (let i = teams.length - 1; i > 0; i--) {
    const j = Math.floor(r() * (i + 1));
    [teams[i], teams[j]] = [teams[j], teams[i]];
  }
  const clients = teams.map((team, i) => {
    const high = r() < highShare;
    return {
      id: `c${String(i + 1).padStart(3, "0")}`,
      team,
      // agent 1 of each team is registered high in C; agents 2 and 3 are low
      agent: high ? `${team}-agent-1` : `${team}-agent-${2 + Math.floor(r() * 2)}`,
      priority: usePriority && high ? "high" : "low",
      server: servers[i % nServers],
      call: 0,
      attempt: 0,
      nextAt: Math.floor(r() * 300), // the burst: everyone starts within 300 ms
      busy: false,
      done: false,
    };
  });

  const iso = (t) => new Date(t0 + t).toISOString();
  function emit(file, serverId, t, ev, req, extra = {}) {
    const line = {
      v: 1,
      ts: iso(t),
      run_id: runId,
      server_id: serverId,
      seq: ++seq[file],
      event: ev,
      request_id: req ? req.id : null,
      agent_id: req ? req.client.agent : null,
      team: req ? req.client.team : null,
      priority: req ? req.client.priority : "low",
      aged: false,
      reason_code: null,
      queue_wait_ms: null,
      exec_ms: null,
      in_flight: null,
      team_in_flight: null,
      ...extra,
    };
    events.push({ file, t, line });
  }

  // Shared state
  const waiters = []; // {req, enq, order}
  const slots = []; // {req, team, server, acquired, leaseUntil|null}
  const running = []; // {req, remaining, elapsed}
  let order = 0;
  const teamCap = (team) => fleet?.teams?.[team]?.max_concurrent_queries ?? Infinity;
  const slotCount = () => slots.length;
  const teamSlots = (team) => slots.filter((s) => s.team === team).length;

  function nextCall(c, t) {
    c.busy = false;
    c.call++;
    c.attempt = 0;
    if (c.call >= callsPerClient) c.done = true;
    else c.nextAt = t + 50 + Math.floor(r() * 200);
  }

  function issue(c, t) {
    const s = c.server;
    const req = { id: `Q-${s}-${String(++reqCounter[s]).padStart(4, "0")}`, client: c, server: s, t };
    c.busy = true;
    clientLines.push({
      t,
      line: { request_id: req.id, client: c.id, call: c.call, attempt: c.attempt, server_id: s },
    });
    emit(s, s, t, "requested", req);
    if (!fleet) {
      running.push({ req, remaining: work(), elapsed: 0 });
      emit(s, s, t, "started", req);
      return null;
    }
    const w = { req, enq: t, order: order++, aged: false };
    waiters.push(w);
    return w;
  }

  // query cost varies: 60-140 % of the base time
  const work = () => db.base_exec_ms * (0.6 + 0.8 * r());

  function rateFor(n) {
    if (n <= db.capacity) return 1;
    return db.capacity / n / (1 + (db.contention * (n - db.capacity)) / db.capacity);
  }

  function admit(w, t) {
    const { req } = w;
    waiters.splice(waiters.indexOf(w), 1);
    slots.push({ req, team: req.client.team, server: req.server, acquired: t, leaseUntil: null });
    const extra = {
      aged: w.aged,
      queue_wait_ms: t - w.enq,
      in_flight: slotCount(),
      team_in_flight: teamSlots(req.client.team),
    };
    emit(req.server, req.server, t, "admitted", req, extra);
    emit(req.server, req.server, t, "started", req, { aged: w.aged });
    running.push({ req, remaining: work(), elapsed: 0, aged: w.aged });
  }

  function rankOf(w) {
    return w.req.client.priority === "high" || w.aged ? 0 : 1;
  }

  function dispatch(t) {
    if (!fleet) return;
    if (usePriority) {
      for (const w of waiters) {
        if (!w.aged && w.req.client.priority === "low" && t - w.enq >= fleet.low_priority_aging_ms) w.aged = true;
      }
    }
    const ranked = waiters
      .slice()
      .sort((a, b) => (usePriority ? rankOf(a) - rankOf(b) : 0) || a.enq - b.enq || a.order - b.order);
    for (const w of ranked) {
      if (slotCount() >= fleet.max_concurrent_queries) break;
      if (teamSlots(w.req.client.team) >= teamCap(w.req.client.team)) continue;
      admit(w, t);
    }
  }

  function release(req) {
    const i = slots.findIndex((s) => s.req === req);
    if (i >= 0) slots.splice(i, 1);
  }

  const horizon = 180_000;
  let t = 0;
  for (; t <= horizon; t++) {
    // 1. a server is killed
    if (o.kill && t === o.kill.atMs && alive.has(o.kill.server)) {
      const dead = o.kill.server;
      alive.delete(dead);
      marks.push({ ts: iso(t), kind: "server_killed", server_id: dead, label: `Server ${dead} killed` });
      const lease = fleet?.lease_ms ?? 0;
      for (const s of slots) {
        if (s.server !== dead) continue;
        // leases are renewed every lease_ms / 3 while the query runs; the last renewal was before t
        const period = lease / 3;
        const renewals = Math.floor((t - s.acquired) / period);
        s.leaseUntil = s.acquired + renewals * period + lease;
      }
      for (let i = running.length - 1; i >= 0; i--) if (running[i].req.server === dead) running.splice(i, 1);
      for (let i = waiters.length - 1; i >= 0; i--) if (waiters[i].req.server === dead) waiters.splice(i, 1);
      const others = servers.filter((s) => alive.has(s));
      let k = 0;
      for (const c of clients) {
        if (c.server !== dead) continue;
        c.server = others[k++ % others.length];
        if (c.done) continue;
        // the call in progress is lost with its connection; the client reconnects and moves on
        if (c.busy) {
          c.busy = false;
          c.call++;
          c.attempt = 0;
          if (c.call >= callsPerClient) c.done = true;
        }
        if (!c.done) c.nextAt = Math.max(c.nextAt, t + 500);
      }
    }

    // 2. expired leases are reclaimed by the next server that looks
    for (let i = slots.length - 1; i >= 0; i--) {
      const s = slots[i];
      if (s.leaseUntil !== null && s.leaseUntil <= t) {
        slots.splice(i, 1);
        const by = servers.find((x) => alive.has(x));
        emit(by, s.server, t, "slot_reclaimed", s.req, {
          reason_code: "LEASE_EXPIRED",
          in_flight: slotCount(),
          team_in_flight: teamSlots(s.team),
        });
      }
    }

    // 3. the database advances one millisecond
    const rate = rateFor(running.length);
    for (let i = running.length - 1; i >= 0; i--) {
      const q = running[i];
      q.remaining -= rate;
      q.elapsed += 1;
      const ok = q.remaining <= 0;
      if (!ok && q.elapsed < db.query_timeout_ms) continue;
      running.splice(i, 1);
      release(q.req);
      const c = q.req.client;
      emit(q.req.server, q.req.server, t, "finished", q.req, {
        aged: q.aged ?? false,
        reason_code: ok ? "ok" : "error",
        exec_ms: Math.round(q.elapsed),
        in_flight: fleet ? slotCount() : null,
        team_in_flight: fleet ? teamSlots(c.team) : null,
      });
      nextCall(c, t);
    }

    // 4. new requests (calls and retries) arrive
    const arrived = [];
    for (const c of clients) {
      if (c.done || c.busy || c.nextAt !== t) continue;
      const w = issue(c, t);
      if (w) arrived.push(w);
    }

    // 5. free slots go to the best-ranked waiters
    dispatch(t);
    for (const w of arrived) {
      if (waiters.includes(w)) emit(w.req.server, w.req.server, t, "queued", w.req);
    }

    // 6. waiters past max_wait_ms give up with busy
    if (fleet) {
      for (const w of waiters.slice()) {
        if (t - w.enq < fleet.max_wait_ms) continue;
        waiters.splice(waiters.indexOf(w), 1);
        const { req } = w;
        const c = req.client;
        const teamFull = teamSlots(c.team) >= teamCap(c.team);
        emit(req.server, req.server, t, "timed_out", req, {
          aged: w.aged,
          reason_code: teamFull ? "TEAM_BUSY" : "FLEET_BUSY",
          queue_wait_ms: t - w.enq,
        });
        if (c.attempt < maxRetries) {
          c.busy = false;
          c.attempt++;
          c.nextAt = t + Math.round(fleet.retry_after_ms * (0.5 + r()));
        } else {
          nextCall(c, t);
        }
      }
    }

    const finished = clients.every((c) => c.done) && running.length === 0 && waiters.length === 0;
    if (finished && slots.every((s) => s.leaseUntil === null)) break;
  }

  return {
    runId,
    condition,
    startedAt: iso(0),
    durationMs: t,
    servers,
    fleet,
    db,
    clients: nClients,
    callsPerClient,
    maxRetries,
    events,
    clientLines,
    marks,
  };
}
