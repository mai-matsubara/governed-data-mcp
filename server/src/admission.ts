/**
 * Admission to the shared database for the whole fleet (ADR 0014): at most N queries run at once
 * across every server sharing the state, and at most N per team; two priorities with aging.
 *
 * Slots and waiters live in the state store, so every server sees the same ones. Each server runs
 * one admission loop ("tick"): one short transaction that registers its new waiters, refreshes the
 * leases of its waiters and running queries, frees slots it released, removes slots whose lease ran
 * out (a dead server's), ranks every waiter of the fleet and takes the slots its own waiters won.
 * A server ticks when a call arrives or a slot is freed, every 25-50 ms while it has waiters, and
 * every lease/3 while it runs queries; so the load on the state database grows with the number of
 * servers, not with the number of waiting calls.
 *
 * Nothing here is held open while a call waits: no transaction, no database connection.
 */
import { randomBytes } from "node:crypto";
import { createWriteStream, mkdirSync, type WriteStream } from "node:fs";
import { dirname } from "node:path";
import type { FleetPolicy } from "./policy.js";
import type { Slot, Store, Waiter } from "./store.js";

export type Priority = "high" | "low";
export type BusyCode = "FLEET_BUSY" | "TEAM_BUSY" | "LEASE_LOST";

/** Who a call is, for admission. Every field comes from the server: identity and policy. */
export interface Ticket {
  /** The server's id for the call (its quota reservation id). */
  requestId: string;
  agent: string | null;
  team: string | null;
  priority: Priority;
}

/** The call got no slot: it may come back after `retryAfterMs`. */
export class BusyError extends Error {
  constructor(
    readonly code: BusyCode,
    message: string,
    readonly retryAfterMs: number,
  ) {
    super(message);
  }
}

// ---- ranking (pure) -------------------------------------------------------

export interface Caps {
  global: number;
  teams: Record<string, number>;
}

/**
 * Which waiters get a slot now. Waiters are ranked by effective priority (a low one that has
 * waited `agingMs` counts as high), then by when they started waiting. Slots go down the ranking;
 * a waiter whose team is full is skipped and does not block other teams. Returns the ids granted,
 * and for the others why they wait.
 */
export function rank(
  waiters: Waiter[],
  live: { team: string | null }[],
  caps: Caps,
  now: number,
  agingMs: number,
): { granted: Set<string>; blocked: Map<string, BusyCode> } {
  const eff = (w: Waiter) => (w.priority === "high" || now - w.enqueuedAt >= agingMs ? 0 : 1);
  const order = [...waiters].sort((a, b) => eff(a) - eff(b) || a.enqueuedAt - b.enqueuedAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  let free = caps.global - live.length;
  const teamFree = new Map<string, number>();
  for (const [t, cap] of Object.entries(caps.teams)) teamFree.set(t, cap - live.filter((s) => s.team === t).length);
  const granted = new Set<string>();
  const blocked = new Map<string, BusyCode>();
  for (const w of order) {
    if (free <= 0) {
      blocked.set(w.id, "FLEET_BUSY");
      continue;
    }
    const tf = w.team === null ? undefined : teamFree.get(w.team);
    if (tf !== undefined && tf <= 0) {
      blocked.set(w.id, "TEAM_BUSY");
      continue;
    }
    granted.add(w.id);
    free--;
    if (tf !== undefined) teamFree.set(w.team!, tf - 1);
  }
  return { granted, blocked };
}

// ---- event log --------------------------------------------------------------

export type FleetEventType = "requested" | "queued" | "admitted" | "started" | "finished" | "rejected" | "timed_out" | "slot_reclaimed";

/** One line of the event log (JSONL, v1; ADR 0014). Never SQL, arguments, rows, subjects or secrets. */
export interface FleetEvent {
  v: 1;
  ts: string;
  run_id: string;
  server_id: string;
  seq: number;
  event: FleetEventType;
  request_id: string;
  agent_id: string | null;
  team: string | null;
  priority: Priority;
  aged: boolean;
  reason_code: string | null;
  queue_wait_ms: number | null;
  exec_ms: number | null;
  in_flight: number | null;
  team_in_flight: number | null;
}

export interface EventSink {
  write(e: FleetEvent): void;
  close(): Promise<void>;
}

/** Appends events to a file. A write that fails is dropped: the log never fails a call. */
export function fileSink(path: string): EventSink {
  mkdirSync(dirname(path), { recursive: true });
  const out: WriteStream = createWriteStream(path, { flags: "a" });
  out.on("error", () => {});
  return {
    write: (e) => {
      out.write(`${JSON.stringify(e)}\n`);
    },
    close: () => new Promise((r) => out.end(r)),
  };
}

// ---- the admission loop -------------------------------------------------------

export interface AdmissionOptions {
  serverId?: string;
  runId?: string;
  events?: EventSink | null;
  /** The data backend's query timeout; the lease must outlive it. */
  queryTimeoutMs: number;
  now?: () => number;
}

/** How long a waiter row counts without its server refreshing it. */
const WAITER_LEASE_MS = 1000;

interface Waiting {
  w: Waiter;
  t: Ticket;
  deadline: number;
  registered: boolean;
  queued: boolean;
  /** Why it is still waiting, from the last tick. */
  blocked?: BusyCode;
  resolve: (v: { inFlight: number; teamInFlight: number | null; aged: boolean }) => void;
  reject: (e: BusyError) => void;
}

interface Held {
  t: Ticket;
  lost?: () => void;
}

export class Admission {
  readonly serverId: string;
  readonly runId: string;
  private readonly now: () => number;
  private readonly events: EventSink | null;
  private readonly caps: Caps;
  private seq = 0;
  private readonly waiting = new Map<string, Waiting>();
  private readonly held = new Map<string, Held>();
  private readonly toRemove = new Set<string>();
  private readonly toRelease = new Map<string, (c: { inFlight: number; teamInFlight: Map<string, number> }) => void>();
  private running: Promise<void> | null = null;
  private lastRefresh = 0;
  private lastRenew = 0;
  private again = false;
  private poll: NodeJS.Timeout | null = null;
  private readonly heartbeat: NodeJS.Timeout;
  private closed = false;

  constructor(
    private readonly store: Store,
    readonly fleet: FleetPolicy,
    o: AdmissionOptions,
  ) {
    if (fleet.lease_ms <= o.queryTimeoutMs) {
      throw new Error(`fleet.database.lease_ms (${fleet.lease_ms}) must exceed the query timeout (${o.queryTimeoutMs} ms)`);
    }
    this.serverId = o.serverId ?? `srv-${randomBytes(3).toString("hex")}`;
    this.runId = o.runId ?? `run-${randomBytes(4).toString("hex")}`;
    this.now = o.now ?? Date.now;
    this.events = o.events ?? null;
    this.caps = {
      global: fleet.max_concurrent_queries,
      teams: Object.fromEntries(Object.entries(fleet.teams).map(([t, v]) => [t, v.max_concurrent_queries])),
    };
    // Renew the leases of running queries; unref'd so it never keeps a process alive.
    this.heartbeat = setInterval(() => {
      if (this.held.size) this.kick();
    }, Math.max(50, Math.floor(fleet.lease_ms / 3)));
    this.heartbeat.unref();
    // Where the store can tell us, a slot freed on another server wakes our waiters at once.
    this.unsubscribe = store.onFleetChange
      ? store
          .onFleetChange(() => {
            if (this.waiting.size) this.kick();
          })
          .catch(() => async () => {})
      : Promise.resolve(async () => {});
  }

  private readonly unsubscribe: Promise<() => Promise<void>>;

  /** Runs `work` while holding a slot; throws BusyError if no slot came within max_wait_ms. */
  async run<T>(t: Ticket, work: () => Promise<T>, outcome: (r: T) => "ok" | "error" = () => "ok"): Promise<T> {
    const start = this.now();
    this.emit("requested", t, {});
    const cap = t.team === null ? undefined : this.caps.teams[t.team];
    if (cap === 0 || this.closed) {
      this.emit("rejected", t, { reason_code: "TEAM_BUSY", queue_wait_ms: 0 });
      throw this.busy("TEAM_BUSY", t);
    }
    let got: { inFlight: number; teamInFlight: number | null; aged: boolean };
    try {
      got = await new Promise((resolve, reject) => {
        const w: Waiter = { id: t.requestId, team: t.team, priority: t.priority, serverId: this.serverId, agent: t.agent, enqueuedAt: start, leaseUntil: start + WAITER_LEASE_MS };
        this.waiting.set(t.requestId, { w, t, deadline: start + this.fleet.max_wait_ms, registered: false, queued: false, resolve, reject });
        this.kick();
      });
    } catch (e) {
      this.emit("timed_out", t, { reason_code: (e as BusyError).code, queue_wait_ms: this.now() - start });
      throw e;
    }
    this.emit("admitted", t, { queue_wait_ms: this.now() - start, in_flight: got.inFlight, team_in_flight: got.teamInFlight, aged: got.aged });

    let lostReject: ((e: BusyError) => void) | undefined;
    const lost = new Promise<never>((_, reject) => (lostReject = reject));
    lost.catch(() => {});
    this.held.set(t.requestId, {
      t,
      lost: () => lostReject!(new BusyError("LEASE_LOST", "the database slot of this query was reclaimed; try again", this.retryAfter())),
    });
    const execStart = this.now();
    this.emit("started", t, {});
    let result: T | undefined;
    let failed = false;
    try {
      // A slot reclaimed while the query runs ends the call at once (ADR 0014). The query itself is
      // bounded by the backend's timeout, which the lease outlives.
      result = await Promise.race([work(), lost]);
      return result;
    } catch (e) {
      failed = true;
      throw e;
    } finally {
      const execMs = this.now() - execStart;
      const ts = new Date().toISOString();
      const code = failed ? "error" : outcome(result as T);
      this.held.delete(t.requestId);
      void this.release(t.requestId).then((c) =>
        this.emit("finished", t, { reason_code: code, exec_ms: execMs, in_flight: c.inFlight, team_in_flight: t.team ? (c.teamInFlight.get(t.team) ?? 0) : null }, ts),
      );
    }
  }

  /** Frees the slot in the next tick; resolves with the counts after it. */
  private release(id: string): Promise<{ inFlight: number; teamInFlight: Map<string, number> }> {
    return new Promise((r) => {
      this.toRelease.set(id, r);
      this.kick();
    });
  }

  private retryAfter(): number {
    const base = this.fleet.retry_after_ms;
    return Math.round(base * (0.5 + Math.random()));
  }

  private busy(code: BusyCode, t: Ticket): BusyError {
    const msg =
      code === "TEAM_BUSY"
        ? `the database is at its limit for team ${t.team}; nothing ran and nothing was charged to the daily quota; try again later`
        : "the database is at its limit for all agents; nothing ran and nothing was charged to the daily quota; try again later";
    return new BusyError(code, msg, this.retryAfter());
  }

  /** Runs a tick now, or right after the one running. */
  private kick() {
    if (this.running) {
      this.again = true;
      return;
    }
    this.running = this.tick()
      .catch((e) => {
        process.stderr.write(`governed-data-mcp: admission tick failed: ${(e as Error).message}\n`);
      })
      .finally(() => {
        this.running = null;
        if (this.again) {
          this.again = false;
          this.kick();
        } else this.schedule();
      });
  }

  /** With a change channel (Postgres) polling is only the fallback; without one it is how waiters learn. */
  private pollMs(): number {
    return this.store.onFleetChange ? 100 + Math.random() * 50 : 25 + Math.random() * 25;
  }

  private schedule() {
    if (this.poll || (!this.waiting.size && !this.toRelease.size && !this.toRemove.size)) return;
    this.poll = setTimeout(() => {
      this.poll = null;
      this.kick();
    }, this.pollMs());
  }

  private async tick() {
    const now = this.now();
    // Calls past their deadline give up here; their rows go in this tick.
    for (const [id, x] of this.waiting) {
      if (now >= x.deadline) {
        this.waiting.delete(id);
        if (x.registered) this.toRemove.add(id);
        x.reject(this.busy(x.blocked ?? "FLEET_BUSY", x.t));
      }
    }
    const add = [...this.waiting.values()].filter((x) => !x.registered);
    const remove = [...this.toRemove];
    const release = [...this.toRelease];
    // Leases are refreshed when due, not on every tick: each statement here is a round trip
    // while the fleet's admission lock is held.
    const refresh = now - this.lastRefresh >= WAITER_LEASE_MS / 3;
    const renewDue = now - this.lastRenew >= this.fleet.lease_ms / 3;
    const renew = renewDue ? [...this.held.keys()] : [];
    const mine = new Set(this.waiting.keys());
    const lease = this.fleet.lease_ms;
    const agingMs = this.fleet.low_priority_aging_ms;

    const out = await this.store.write(async (tx) => {
      const f = tx.fleet;
      await f.lock();
      // The time once the lock is held: getting it can take long (SQLite blocks the whole process
      // while it waits), and a lease written with the earlier time could already have run out.
      const at = this.now();
      const reclaimed = await f.expireSlots(at);
      await f.expireWaiters(at);
      await f.removeWaiters(remove);
      await f.removeSlots(release.map(([id]) => id));
      await f.addWaiters(add.map((x) => ({ ...x.w, leaseUntil: at + WAITER_LEASE_MS })));
      if (refresh) await f.refreshWaiters(this.serverId, at + WAITER_LEASE_MS);
      const kept = new Set(await f.renewSlots(renew, at + lease));
      let waiters = await f.waiters();
      // A call still waiting here whose row is gone: this server did not refresh it in time (its ticks
      // stalled), so another server removed it as expired. Register it again, in its original place;
      // otherwise it could never win a slot and would end busy with slots free.
      const present = new Set(waiters.map((w) => w.id));
      const lost = [...this.waiting.values()].filter((x) => x.registered && mine.has(x.w.id) && !present.has(x.w.id));
      if (lost.length) {
        const back = lost.map((x) => ({ ...x.w, leaseUntil: at + WAITER_LEASE_MS }));
        await f.addWaiters(back);
        waiters = [...waiters, ...back];
      }
      const live = await f.slots();
      const r = rank(waiters, live, this.caps, at, agingMs);
      const won = waiters.filter((w) => r.granted.has(w.id) && mine.has(w.id));
      const slots: Slot[] = won.map((w) => ({ id: w.id, team: w.team, priority: w.priority, serverId: this.serverId, agent: w.agent, acquiredAt: at, leaseUntil: at + lease }));
      await f.addSlots(slots);
      await f.removeWaiters(won.map((w) => w.id));
      if (release.length || reclaimed.length || remove.length) await f.notify();
      // The backstop: whatever the ranking did, no grant may leave a cap exceeded. Counted again
      // from the table, not from the ranking.
      const after = slots.length ? await f.slots() : live;
      if (slots.length) {
        const byTeam = (t: string) => after.filter((s) => s.team === t).length;
        if (after.length > this.caps.global || slots.some((s) => s.team !== null && this.caps.teams[s.team] !== undefined && byTeam(s.team) > this.caps.teams[s.team]!)) {
          throw new Error("admission backstop: a grant would exceed a cap");
        }
      }
      const teamCounts = new Map<string, number>();
      for (const s of after) if (s.team !== null) teamCounts.set(s.team, (teamCounts.get(s.team) ?? 0) + 1);
      return { reclaimed, kept, won, blocked: r.blocked, inFlight: after.length, teamCounts };
    });

    if (refresh) this.lastRefresh = now;
    if (renewDue) this.lastRenew = now;
    for (const x of add) x.registered = true;
    for (const id of remove) this.toRemove.delete(id);
    for (const [id, done] of release) {
      this.toRelease.delete(id);
      done({ inFlight: out.inFlight, teamInFlight: out.teamCounts });
    }
    for (const s of out.reclaimed) {
      this.emit(
        "slot_reclaimed",
        { requestId: s.id, agent: s.agent, team: s.team, priority: s.priority },
        { reason_code: "LEASE_EXPIRED", in_flight: out.inFlight },
        undefined,
        s.serverId,
      );
    }
    for (const id of renew) if (!out.kept.has(id)) this.held.get(id)?.lost?.();
    for (const w of out.won) {
      const x = this.waiting.get(w.id);
      if (!x) continue;
      this.waiting.delete(w.id);
      x.resolve({
        inFlight: out.inFlight,
        teamInFlight: w.team === null ? null : (out.teamCounts.get(w.team) ?? 0),
        aged: w.priority === "low" && now - w.enqueuedAt >= agingMs,
      });
    }
    for (const [id, x] of this.waiting) {
      x.blocked = out.blocked.get(id) ?? x.blocked;
      if (!x.queued) {
        x.queued = true;
        this.emit("queued", x.t, { reason_code: x.blocked ?? null });
      }
    }
  }

  private emit(
    event: FleetEventType,
    t: Ticket,
    f: Partial<Pick<FleetEvent, "reason_code" | "queue_wait_ms" | "exec_ms" | "in_flight" | "team_in_flight" | "aged">>,
    ts = new Date(this.now()).toISOString(),
    serverId = this.serverId,
  ) {
    if (!this.events) return;
    this.events.write({
      v: 1,
      ts,
      run_id: this.runId,
      server_id: serverId,
      seq: ++this.seq,
      event,
      request_id: t.requestId,
      agent_id: t.agent,
      team: t.team,
      priority: t.priority,
      aged: f.aged ?? false,
      reason_code: f.reason_code ?? null,
      queue_wait_ms: f.queue_wait_ms ?? null,
      exec_ms: f.exec_ms ?? null,
      in_flight: f.in_flight ?? null,
      team_in_flight: f.team_in_flight ?? null,
    });
  }

  /** Stops taking calls, frees what this server holds, closes the event log. */
  async close() {
    this.closed = true;
    clearInterval(this.heartbeat);
    if (this.poll) clearTimeout(this.poll);
    this.poll = null;
    // Wait until no tick runs: one can chain another when it ends (a release that came in meanwhile),
    // and that one must not touch the state after close() returns. Frees what is left; a few tries
    // only, in case the state database is gone.
    for (let tries = 0; ; ) {
      while (this.running) await this.running.catch(() => {});
      if (!(this.toRelease.size || this.toRemove.size) || tries++ >= 3) break;
      this.kick();
    }
    if (this.poll) clearTimeout(this.poll);
    this.poll = null;
    await (await this.unsubscribe)();
    await this.events?.close();
  }
}
