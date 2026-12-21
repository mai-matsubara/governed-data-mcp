# ADR 0014: Admission to the shared database, for the whole fleet of agents

Status: **Proposed**. The problem is reproduced (below); nothing of the decision is built yet.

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

**Reproduced on the current code**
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

Every query reaches the database at once; the daily quotas never see it. The cap checks in that file are
`it.fails` (expected to fail) so CI stays green; they turn red once admission holds the caps, and then become
plain `it`. Three servers on one SQLite file cannot run in one test process (a second connection's
`BEGIN IMMEDIATE` blocks the event loop the first needs to commit); that setup is measured with real server
processes in stage 2, as in `multi-server.test.ts`.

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

In `policy/policy.yaml` (stage 2; the schema is strict, so the section is added with the code that reads it):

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
- Server-authored lookups (the order lookup of `request_action` / `execute_action`) are point reads by key and
  stay outside admission in this version.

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
- **Waiting is polling, kept cheap.** Within one server, waiters queue in memory and are woken when a local slot is
  released; only the oldest local waiter per team and priority polls the shared state (every 25–50 ms, jittered).
  The poll load on the state database is therefore bounded by servers × teams × 2, not by the number of waiting
  calls. LISTEN/NOTIFY would cut latency further; it is not needed to hold the caps.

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
   Postgres enforces it itself with `statement_timeout`), checked when the policy loads. A query whose server froze
   is killed by the database before its slot can be reclaimed.
2. **No renewal, no query.** If a renewal fails, or finds the slot gone, the server cancels the query (DuckDB
   `interrupt`, Postgres cancel) and returns `busy`. A server never keeps running work it cannot show a slot for.

Left: with the in-process DuckDB backend the timeout timer runs on the server's own event loop, so a frozen
process does not cancel its query. There the "database" is each server's own memory, not a shared one, so a
fleet cap protects mainly the shared Postgres backend.

### Event log

One JSON line per state change, for the benchmark and a later dashboard (a live view, and a replay). Written by
each server to its own file (`GDM_FLEET_EVENTS`, default `var/fleet/events-<server_id>.jsonl`); a replay merges the
files by `ts`. Writing it never fails a call: unlike the audit log it is telemetry, not a record that gates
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
| `in_flight`, `team_in_flight` | int | slots held after this event, as seen by the acquiring transaction (on `admitted`, `finished`) |

- `requested`: passed policy, needs a slot. `queued`: no slot at once, waiting. `admitted`: got a slot.
  `started` / `finished`: the database work inside the slot. `rejected`: refused without waiting (a cap of 0, or
  the server shutting down). `timed_out`: waited `max_wait_ms`. `slot_reclaimed`: an expired slot was removed
  (`request_id` is the slot's call; `server_id` the server that held it).
- **Never in the log**: SQL text or literals, tool arguments, result rows, the person's subject (an email),
  tokens, keys. Agent and team names are configuration, not personal data. Who did what stays in the audit log;
  the two are joined, when needed, by `request_id`.
- All ids and fields are set by the authenticated server side; nothing in a call can set them.

### Benchmark plan (stage 2)

Acceptance criteria are fixed here, before anything is measured.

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

## Not covered

- Budgets per team (CPU, rows or cost per hour), fairness beyond aging, weights or more than two levels.
- A persistent job queue: a call either runs within `max_wait_ms` or is told to come back.
- Coordination by a model, or agents reporting their own load.
- Orchestration (Kubernetes or similar) and autoscaling of servers.
- Rate limiting of calls before they reach the server; a flood of `busy` calls still costs the server work.
- Admission for server-authored lookups and for the payment worker; the database's own limits
  (`max_connections`) stay as they are.
- Calls with no agent (`unregistered_clients: as_person`) count toward the global cap only, as `low`, with no team.
