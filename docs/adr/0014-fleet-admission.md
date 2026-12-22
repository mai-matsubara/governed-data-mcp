# ADR 0014: Admission to the shared database, for the whole fleet of agents

Status: **Accepted** (2026-12-21). Proposed with the problem reproduced and the acceptance criteria fixed; then
built and measured. What changed on the way is under [Deviations](#deviations-from-the-proposal).

## Context

Every limit so far is about *what* one person may do, through one agent, per day: which data
([ADR 0001](0001-two-enforcement-layers.md)), how many queries and rows ([ADR 0004](0004-approvals-quotas-audit.md)),
held under calls sent together and across servers ([ADR 0010](0010-concurrency-and-idempotency.md),
[ADR 0011](0011-shared-state-postgres.md)). Nothing limits *how many queries run on the database at the same
moment*. With many agents, each can stay far inside its own daily quota while all of them together load the
database at once. Asking agents to slow down (in a prompt) or to report their own load does not help: an agent
does not know what the others are doing, and a misbehaving one would not comply. The limit has to be enforced
where every query passes, and counted in state that every server shares.

The only limit that exists today is accidental: the Postgres data backend opens at most 8 connections per server
(`pg.ts`), so N servers allow 8·N queries at once and queue the rest in memory with no timeout. The DuckDB
backend has no limit at all.

**Reproduced on the code before this ADR**
([`server/test/fleet-admission.test.ts`](../../server/test/fleet-admission.test.ts)). 60 people, 20 per team,
each through one of nine registered agents (three per team), send one `query` each, at once. The database is a
stand-in that takes 200 ms per query and counts how many run at the same time
([`server/test/delay-backend.ts`](../../server/test/delay-backend.ts)); several servers share one instance, as they
share one database.

| Setup | Calls | Allowed | Daily queries used per person | Peak running at once | Peak per team (finance / analytics / support) |
|---|---:|---:|---:|---:|---|
| 1 server, SQLite state | 60 | 60 | 1 of 200 | **60** | 20 / 20 / 20 |
| 1 server, Postgres state | 60 | 60 | 1 of 200 | **60** | 20 / 20 / 20 |
| 3 servers, shared Postgres state | 60 | 60 | 1 of 200 | **60** | 20 / 20 / 20 |
| proposed cap | | | | 10 | 4 / 3 / 3 |

Every query reaches the database at once; the daily quotas never see it. The cap checks were first committed as
`it.fails` (expected to fail), so CI stayed green; with admission they are plain `it` and pass: peak 10, per team
4 / 3 / 3, in all three setups, while the same file still measures the burst without admission (60 at once).
Three servers on one SQLite file cannot run in one test process (a second connection's `BEGIN IMMEDIATE` blocks
the event loop the first needs to commit); that setup and shared Postgres are checked with six real `gdm serve`
processes in [`server/test/fleet-processes.test.ts`](../../server/test/fleet-processes.test.ts), counting from
timings each process writes itself: peak 10, per team 4 / 3 / 3, on both.

## Decision

### Two kinds of limit, kept apart

| | Daily quotas (ADR 0004/0010/0011) | Fleet admission (this ADR) |
|---|---|---|
| protects | the data: how much one person may pull | the database: how much work runs at once |
| unit | calls and rows per person (and agent) per day | queries running at the same moment, fleet-wide and per team |
| when full | `deny` / `QUOTA_EXCEEDED`, final for the day | short wait, then `busy` with a retry hint |
| counted from | the audit log | live slots in shared state |

They answer different questions and fail differently, so neither is expressed through the other. A call needs both.

### Configuration

In [`policy/policy.yaml`](../../policy/policy.yaml):

```yaml
fleet:
  database:
    max_concurrent_queries: 10      # fleet-wide, across every server sharing the state
    max_wait_ms: 2000               # how long a call may wait for a slot
    retry_after_ms: 1000            # hint returned with busy (jittered ±50%)
    lease_ms: 15000                 # must exceed the query timeout; see "A server that dies"
    low_priority_aging_ms: 1000     # see "Two priorities"
    teams:
      finance:   { max_concurrent_queries: 4 }
      analytics: { max_concurrent_queries: 3 }
      support:   { max_concurrent_queries: 3 }

agents:
  support-bot:
    team: support
    priority: high                  # high | low; default low
  analytics-agent:
    team: analytics
  finance-reporting:                # new: refund totals only, for the finance analyst role
    team: finance
```

- **Team and priority come from the agent's registration**, which is policy, read at startup. Not from tool
  arguments, the prompt, or anything the agent says about itself: the agent is identified by the identity source
  (OAuth `act` claim, `GDM_AGENT` on stdio; [ADR 0007](0007-agent-identity.md)), and its team and priority are
  looked up from that.
- Loading the policy fails if a team cap exceeds the global cap, an agent names a team that is not listed, or
  `lease_ms` is not larger than the query timeout.
- Without a `fleet` section nothing changes (no admission, as today).

### Where admission sits

```
query(p, sql)
  agent gate (registered, allowed this tool)                       ── deny, final
  daily quota: check and reserve one call (one short transaction)  ── deny, final
  layer 1: analyze and decide                                      ── deny, final; never takes a slot
  ┌ admission: wait for a slot (global and team), at most max_wait_ms  ── busy, retryable
  │   group-size check   ─┐ the database work
  │   execute (layer 2)  ─┘
  └ release the slot
  audit entry: settles the daily quota, charges rows
```

- Only work that reaches the database holds a slot. A query denied by policy is refused before admission and
  never waits; a slot is never held while analysing.
- The engine gets the slot as a wrapper around its database work (`engine.query(p, sql, { admit })`), so the
  group-size check and the query itself are both inside it, and the engine stays unaware of teams.
- **Waiting does not consume daily quota.** The call's quota reservation is held while it waits (so calls sent
  together still cannot overrun the quota), but a call that ends `busy` writes its audit entry with decision
  `busy`, which releases the reservation and is not counted by `usageToday`. In Postgres the `quota_locks.reserved`
  backstop is decremented in the same transaction. Only admitted calls and policy denials count, as today.
- **No transaction is held while waiting.** The quota transaction commits before the wait; each attempt to take a
  slot is its own short transaction; the data connection (Postgres pool) is taken only after the slot.
- **The Postgres data pool** was the accidental limit (8 connections per server, waiting without end). It is now at
  least the fleet cap, since one server may hold every slot, and waiting for a connection is bounded by the query
  timeout. Admission, not the pool, decides who waits.
- Server-authored lookups (the order lookup of `request_action` / `execute_action`) are single reads by key and
  stay outside admission.

### When the database is full

A call waits at most `max_wait_ms` (2 s). If it gets no slot in that time it returns, without touching the database:

```json
{ "decision": "busy", "reasons": [{ "code": "FLEET_BUSY", "message": "..." }], "retryable": true, "retryAfterMs": 1130 }
```

`FLEET_BUSY` when the global cap was the one that was full, `TEAM_BUSY` when it was the team's. The retry hint is
jittered so that refused clients do not come back together. The server does not retry on its own beyond the wait.
Permanent refusals keep `decision: "deny"` and carry no retry hint; a client (or the benchmark) retries only
`busy`. A call sees `busy` only after it passed every policy check, so it reveals nothing a denial would not.

### Slots in shared state

Slots live in the state store, next to the quota reservations, so every server that shares the state shares the
caps: SQLite by default (one machine, several processes on one file), Postgres when several machines share it.

- `fleet_slots (id, team, priority, server_id, request_id, acquired_at, lease_until)` and
  `fleet_waiters (request_id, team, priority, server_id, enqueued_at, lease_until)`.
- **Acquire is one transaction**: SQLite `BEGIN IMMEDIATE`; Postgres locks one `fleet_head` row first (the same
  insert-then-lock pattern as ADR 0011), then counts live slots (`lease_until > now`) globally and for the team,
  checks that no waiter ranks ahead of this one (next section), and inserts the slot. Release deletes it by id.
- **Backstop**: as `quota_locks.reserved <= call_limit` in ADR 0011, the acquire also re-counts after the insert and
  rolls back if a cap would be exceeded, so a bug in the ranking cannot let a slot through.
- **One admission loop per server.** A server does not poll per waiting call: one transaction (a "tick")
  registers its new waiters, frees the slots it released, renews leases when due, removes expired slots, ranks every
  waiter of the fleet and takes the slots its own waiters won. It ticks when a call arrives or finishes, while it has
  waiters, and every lease/3 while it runs queries; ticks that arrive during one coalesce. The load on the state
  database grows with the number of servers, not with the number of waiting calls.
- **Waking other servers.** On Postgres a tick that freed slots sends `NOTIFY`, and the other servers' waiters tick
  at once; polling (100–150 ms) is the fallback. SQLite has no such channel; waiters poll every 25–50 ms.
- **A server whose ticks stall.** A waiter row has a lease of 1 s, refreshed by its server's ticks. A server can stall
  for longer: on SQLite, waiting for the write lock blocks the whole process (up to the 5 s busy timeout), and a slow
  machine does the same. Meanwhile another server removes its rows as expired. Each tick therefore registers again,
  in their original place, any of its own waiters whose rows are gone, and stamps leases with the time taken once
  it holds the lock, not before. (Found after release: without this, such a call could never win a slot and ended
  `busy` with slots free. On one SQLite file with six processes and another process holding the lock for 1.1 s
  during a 30-call burst, 16 of 30 calls were admitted before the fix and 27–28 after; the rest ran out of the 2 s
  wait.)
- **Stopping.** `close()` waits until no tick runs, including one that a finishing tick chained for a release that
  came in meanwhile, so nothing touches the state after it returns.

### Two priorities

`high` and `low`, from the agent's registration. Waiters are ranked by (effective priority, enqueued_at): first in,
first out within a level, high before low. A slot that frees goes to the best-ranked waiter whose team has room;
a waiter whose team is full does not block other teams.

**Anti-starvation: aging.** A low waiter that has waited `low_priority_aging_ms` (1 s) ranks as high from then on,
by its original enqueue time. With `max_wait_ms` = 2 s, a low call therefore competes on equal terms for the second
half of its wait, and under sustained high-priority load low calls still get a share instead of always timing out.
No weights, no reserved slots per priority.

### A server that dies

Each slot has a lease (`lease_ms`, 15 s). A server renews the leases of its running queries every `lease_ms`/3. A
slot whose lease ran out is no longer counted, and the next acquire that sees it deletes it and logs
`slot_reclaimed`. So a crashed server's slots come back after at most one lease.

The risk is a slot reclaimed while its query still runs (the server froze, or lost the state database but not the
data database): the cap is then exceeded by that query. Decided fail-safe:

1. **The lease outlives the query.** `lease_ms` must be larger than the data backend's query timeout (5 s;
   Postgres enforces it itself with `statement_timeout`), checked when the server starts. A query whose server froze
   is killed by the database before its slot can be reclaimed.
2. **No slot, no answer.** If a renewal finds the slot gone, the call ends at once as `busy` (`LEASE_LOST`). The
   query itself is not cancelled (the backend interface has no cancel); it ends at the timeout, which the lease
   outlives. This is the guarantee; the early answer only stops a client from waiting for a result whose slot is
   gone.

Left: with the in-process DuckDB backend the timeout timer runs on the server's own event loop, so a frozen
process does not cancel its query. There the "database" is each server's own memory, not a shared one, so a
fleet cap protects mainly the shared Postgres backend.

### Event log

One JSON line per state change, for the benchmark and a later dashboard (a live view, and a replay). Written by
each server to its own file (`GDM_FLEET_EVENTS`, default `var/fleet/events-<server_id>.jsonl`, `off` to disable;
`GDM_SERVER_ID` and `GDM_RUN_ID` name the server and the run); a replay merges the files by `ts`, then `server_id`
and `seq`. Raw runs to replay are in [`reports/fleet-bench/sample/`](../../reports/fleet-bench/sample/). Writing it never fails a call: unlike the audit log it is telemetry, not a record that gates
anything.

| Field | Type | Notes |
|---|---|---|
| `v` | int | schema version, 1 |
| `ts` | string | ISO 8601 with milliseconds, server clock (UTC) |
| `run_id` | string | set by the operator or benchmark (`GDM_RUN_ID`), else one per server start |
| `server_id` | string | assigned at server start |
| `seq` | int | per server, increasing; orders events with the same `ts` |
| `event` | string | `requested`, `queued`, `admitted`, `started`, `finished`, `rejected`, `timed_out`, `slot_reclaimed` |
| `request_id` | string | the server's id for the call (the quota reservation id, `Q-…`) |
| `agent_id` | string \| null | registered agent name; null for a call without an agent |
| `team` | string \| null | from the agent's registration |
| `priority` | `high` \| `low` | from the agent's registration |
| `aged` | bool | true once a low call ranks as high (anti-starvation) |
| `reason_code` | string \| null | `FLEET_BUSY`, `TEAM_BUSY`, `LEASE_LOST`, `LEASE_EXPIRED`; on `finished`, `ok` or `error` |
| `queue_wait_ms` | number \| null | on `admitted`, `rejected`, `timed_out` |
| `exec_ms` | number \| null | on `finished`: database time inside the slot |
| `in_flight`, `team_in_flight` | int | slots held fleet-wide and in the team after this event, as seen by the admission transaction (on `admitted`, `finished`; `in_flight` also on `slot_reclaimed`) |

- `requested`: passed policy, needs a slot. `queued`: no slot at once, waiting. `admitted`: got a slot.
  `started` / `finished`: the database work inside the slot. `rejected`: refused without waiting (a cap of 0, or
  the server shutting down). `timed_out`: waited `max_wait_ms`. `slot_reclaimed`: an expired slot was removed
  (`request_id` is the slot's call; `server_id` the server that held it). `finished` is written once its slot is
  freed (so `in_flight` counts after the release); its `ts` is when the database work ended.
- **Never in the log**: SQL text or literals, tool arguments, result rows, the person's subject (an email),
  tokens, keys. Agent and team names are configuration, not personal data. Who did what stays in the audit log;
  the two are joined, when needed, by `request_id`.
- All ids and fields are set by the authenticated server side; nothing in a call can set them.

### Benchmark plan

Acceptance criteria were fixed here, before anything was measured. The harness is
[`server/bench/fleet.ts`](../../server/bench/fleet.ts); results are under [Measured](#measured).

- **Clients**: simulated, no model. Each client is a registered agent (teams 40 / 30 / 30 %, 20 % of clients
  `high` in condition C) sending a fixed list of `query` calls in a closed loop over MCP for a fixed time, and
  retrying `busy` after `retryAfterMs`, at most 3 times. N = 1, 10, 50, 100 clients, over 3 servers.
- **Conditions**: A: no fleet section (today). B: global and team caps. C: B plus priorities.
- **Backends**: first the delay backend (fixed exec time, so effects are attributable to admission), then the
  real ones: shared Postgres for data (where the load is on one database), DuckDB for the per-server case.
  For real server processes the delay is a wrapper around the real backend (`GDM_BENCH_DELAY_MS`), so layer 2
  stays real; each process also writes its own start/end times of database work, independent of the
  admission events, from which peaks and cap violations are computed.
- **Repeats**: 5 runs per cell; report the median and the range.
- **Metrics**: success rate (allowed after retries), throughput (queries/s), queue wait and execution time
  separately (p50, p95), completion time of high-priority calls, cap violations (global and per team), timeout
  (`busy`) rate, and recovery after a server holding slots is killed (`SIGKILL`).

| Criterion | Must hold |
|---|---|
| cap violations, global and every team, B and C, every N, every run | **0** |
| condition A at N ≥ 50 exceeds the global cap | yes (the benchmark sees the problem) |
| success rate after retries, B and C, N ≤ 50 | ≥ 99 % |
| throughput, B at N ≥ 50 (delay backend) | ≥ 90 % of cap ÷ exec time |
| queue wait p95, B and C | ≤ `max_wait_ms` + 100 ms |
| exec time p95 on real Postgres, B at N = 100 vs N = 10 | within 20 % (the database is protected); A reported for contrast |
| high-priority p95 completion, C vs B, N = 100 | ≤ 50 % of B's |
| low priority in C, N = 100 | admitted share > 0; no wait beyond `max_wait_ms` + 100 ms |
| killed server: its slots free again | within `lease_ms` + 1 s, with 0 cap violations; throughput back to ≥ 90 % within `lease_ms` + 2 s |
| added latency at N = 1 (B vs A), p50 | ≤ 5 ms SQLite, ≤ 15 ms Postgres |

Results that miss a criterion are reported as such, not re-tuned until they pass.

## Measured

Three `gdm serve-http` processes on one laptop, sharing Postgres state; simulated clients over MCP with bearer
tokens, closed loop for 8 s, retrying `busy` up to 3 times; 5 runs per cell (3 for the real backend), median and
range in [`reports/fleet-bench/summary.md`](../../reports/fleet-bench/summary.md). Every database call is timed by
the server process itself (`GDM_BENCH_TRACE`), independently of the admission code; peaks and violations come from
those timings. In this benchmark mode (and only there) a query result also carries its `request_id`, the id in the
event log and the timings, so each client call can be matched to its admission events and database calls; normal
results, and so what agents see, are unchanged.

**Delay backend** (every database call 200 ms longer; real DuckDB behind it):

| N | | throughput q/s | peak in flight | cap violations | queue wait p95 ms | exec p95 ms | completion p95 ms |
|---:|---|---:|---:|---:|---:|---:|---:|
| 10 | A | 41.3 | 10 | – | 0 | 205 | 259 |
| 10 | B | 38.8 | 10 | 0 | 21 | 206 | 276 |
| 50 | A | 222.8 | **50** | – | 0 | 202 | 243 |
| 50 | B | 45.0 | 10 | 0 | 896 | 204 | 1117 |
| 100 | A | 434.4 | **100** | – | 0 | 202 | 285 |
| 100 | B | 45.0 | 10 | 0 | 1948 | 204 | 2167 |
| 100 | C | 45.0 | 10 | 0 | 1960 | 204 | 2181 (high: 2197) |

With a fixed delay the database does not slow down under load, so A looks fast here: this table shows that the
caps hold and what they cost in waiting, not what overload does to a database. That is the next table.

**Real backend, no injected delay** (DuckDB in each server process; an analytics query of about 300 ms alone,
support about 60 ms, finance a few ms):

| N | | throughput q/s | peak in flight | exec p50 / p95 ms | completion p95 ms |
|---:|---|---:|---:|---:|---:|
| 10 | A | 255.5 | 8 | 1 / 61 | 81 |
| 10 | B | 153.1 | 7 | 1 / 64 | 366 |
| 50 | A | 55.0 | 34 | 237 / 1212 | 1588 |
| 50 | B | 178.5 | 10 | 1 / 68 | 471 |
| 100 | A | 35.1 | 62 | 561 / 2146 | 4105 |
| 100 | B | 161.9 | 10 | 1 / 94 | 1246 |

Without admission, the more agents, the slower every query and the fewer complete: at N = 100 the database work
takes 2.1 s at p95 and throughput falls to 35 q/s. With the caps, execution stays under 100 ms at p95 and
throughput stays at 150–180 q/s. The cost shows at N = 10, where nothing is overloaded: B completes 40 % fewer
queries than A, because each query of a few milliseconds also needs an admission transaction on the shared state
(below).

**A server killed** (SIGKILL a third into a 20 s run, B, N = 50, lease 6 s, 5 runs): its slots were reclaimed
5.9 s (5.86–6.05) after the kill, throughput was back to 90 % of before within 7 s, and no cap was exceeded.

**Acceptance criteria** (as fixed above):

| Criterion | Measured | Met |
|---|---|---|
| cap violations, B and C, every N, every run, and the kill runs | 0 | yes |
| condition A at N ≥ 50 exceeds the global cap | peaks 50–100 | yes |
| success rate after retries, B and C, N ≤ 50 | 100 % | yes |
| throughput, B at N ≥ 50: ≥ 90 % of cap ÷ exec time | 90.5 % | yes, barely |
| queue wait p95, B and C ≤ 2100 ms | max 1980 ms | yes |
| exec p95 on the real backend, B at N = 100 vs N = 10, within 20 % | 64 → 94 ms (+47 %) | **no** |
| high-priority completion p95, C vs B, N = 100: ≤ 50 % | 2197 vs 2170 ms (101 %) | **no** |
| low priority in C, N = 100: admitted, no wait beyond 2100 ms | admitted; max 2012 ms | yes |
| killed server: slots free within lease + 1 s | max 6.05 s | yes |
| killed server: throughput back to 90 % within lease + 2 s | max 7 s | yes |
| added latency at N = 1 (B vs A), p50, Postgres state: ≤ 15 ms | 9 ms | yes |

**Why the two misses.**

- *Priorities did not help.* Two causes, both in the design rather than the code. Every high-priority client was
  in the support team (as the plan fixed), so they queued behind the support team's 3 slots, which 20 urgent
  clients alone overfill; a priority reorders a queue, it does not add capacity. And under sustained overload every
  wait passes the 1 s aging threshold, after which low calls rank as high by their earlier arrival: priority turns
  into first in, first out. An exploratory run after the acceptance runs, with aging set to the full wait (2 s),
  brought high-priority p95 to 1533 ms against 2195 ms (70 %), at the price of more `busy` answers for low ones
  (6.7 % of attempts against 0.9 %). Priorities help when high-priority demand fits its team's cap; sizing caps
  for it, or aging relative to the wait, is a policy choice left open.
- *Execution time still grew 47 % with the caps.* With at most 10 queries at once the database's own work is
  bounded, but on one laptop the three servers, Postgres and 100 clients share the CPU, and at N = 100 more
  analytics queries are among the 10. 94 ms at p95 against 2146 ms without caps is the effect that matters; the
  20 % bound was too tight for this setup.

**The cost of admission.** Each admitted query needs about two short transactions on the shared state (taking the
slot, freeing it), serialized fleet-wide by one lock row. On a laptop Postgres that tops out at roughly 150–180
admissions a second for the whole fleet, which is where the real-backend throughput with caps sits. For queries of a
few milliseconds the admission costs more than the query. If that matters: let each server lease a small block of
slots and hand them out locally, or skip admission for queries the planner knows to be cheap. Not built.

## Deviations from the proposal

- **Waiting**: one admission loop per server for all its waiters, instead of only the oldest local waiter per team
  polling; and Postgres `NOTIFY` wakes other servers when slots are freed, which the proposal called unnecessary.
  Both were added after trial runs fell short of the throughput ceiling, together with renewing leases only when
  due. Most of that shortfall turned out to be the finance query's second database call (below), so what `NOTIFY`
  alone contributes was not measured.
- **A reclaimed slot** ends the call at once but does not cancel the query (no cancel in the backend interface);
  the lease outliving the query timeout is what holds the cap.
- **Real backend measured on DuckDB, not on the Postgres data backend.** Adding the finance agent needs `gdm
  pg-setup` to create its scope, which replaces the data gateway's login on the shared local database; the
  real-backend criterion was therefore measured on DuckDB, where all servers share one machine's CPU instead of one
  database server.
- **Benchmark settings chosen after trial runs, before the measured runs**: the lease is 6 s in the benchmark
  (15 s in `policy.yaml`) so a kill run fits in 20 s; the finance query of the delay runs uses no aggregate-only
  column, because its group-size check is a second database call inside the slot and would make the throughput
  ceiling depend on the query mix; the benchmark's policy lifts the daily quotas, which fast real-backend clients
  otherwise reach within seconds.
- **A new role, `finance_analyst`, for the finance agent** (not in the proposal): refund amounts as totals only
  (`aggregate_only`), dates and reasons; no single refund, no order or customer, no actions, no approvals. The agent
  needs a role that grants this, because an agent only narrows its person's role. The approver role
  (`finance_approver`) stays as it was and reads nothing through MCP: whoever approves refunds should not also be
  the one reading the data about them through an agent. The measured runs above were made while this grant was
  briefly on `finance_approver` (the benchmark's finance clients signed in with that role name); the columns were
  the same, so the load was too, and they were not re-run. Dev and agent cases cover both roles (`a106`, `a154`–
  `a158`, `u033`, `b018`, `b019`, `c004`, `g019`); both regression gates pass.
- **MCP tool descriptions are unchanged** (recorded traces of ADR 0013 depend on them); a `busy` answer explains
  itself and carries `retryable` and `retryAfterMs`.

## Not covered

- Rate limiting of calls before they reach the server: a flood of calls that end `busy` costs the server and the
  state database work, and `busy` calls are not counted by the daily quota. Out of scope by decision.

- Budgets per team (CPU, rows or cost per hour), fairness beyond aging, weights or more than two levels.
- A persistent job queue: a call either runs within `max_wait_ms` or is told to come back.
- Coordination by a model, or agents reporting their own load.
- Orchestration (Kubernetes or similar) and autoscaling of servers.
- Admission for server-authored lookups and for the payment worker; the database's own limits
  (`max_connections`) stay as they are.
- Calls with no agent (`unregistered_clients: as_person`) count toward the global cap only, as `low`, with no team
  (decided, not a gap).
- One machine: the benchmark runs servers, Postgres and clients on one laptop. Clock skew between machines would
  shift lease expiry by the skew.
