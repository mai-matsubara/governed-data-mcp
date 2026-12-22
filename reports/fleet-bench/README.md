# Fleet admission benchmark: results and raw runs

Produced by [`server/bench/fleet.ts`](../../server/bench/fleet.ts) and summarized by
[`server/bench/summarize.ts`](../../server/bench/summarize.ts); design and acceptance criteria in
[ADR 0014](../../docs/adr/0014-fleet-admission.md).

| File | What |
|---|---|
| [`summary.md`](summary.md) | tables and the acceptance criteria, as in the ADR |
| `runs-delay.jsonl` | one line per run: conditions A / B / C, N = 1 / 10 / 50 / 100, 5 runs each, every database call 200 ms longer |
| `runs-kill.jsonl` | B, N = 50, one of three servers killed (SIGKILL) a third into a 20 s run, 5 runs |
| `runs-real.jsonl` | A / B, N = 10 / 50 / 100, 3 runs each, no injected delay (DuckDB, heavier queries) |
| `sample/<cond>-n50/`, `sample/B-n50-kill/` | raw files of one short run each, for replay (4 s; the kill run 12 s, a server killed at 4 s) |
| `sample-real/<cond>-n100/`, `sample-real/B-n100-kill/` | the same on the real backend (no injected delay), N = 100, one run each; cut to a window, see below |

Each sample directory holds what one run wrote:

- `events-s0.jsonl` … `events-s2.jsonl`: the admission event log of each server (JSONL v1, schema in ADR 0014).
  Condition A has no fleet section, so its servers write no events.
- `trace-s0.jsonl` …: every database call as timed by the server process itself, independently of admission:
  `{"s": start ms, "e": end ms, "team": ..., "request_id": ...}` (epoch milliseconds). Use these for "how many ran
  at once". One query can make more than one database call (a finance total first checks group sizes).
- `calls.jsonl`: what each simulated client saw: `c` (client), `kind`, `team`, `high`, `s` / `e` (first attempt
  to final answer, epoch ms), `d` (final decision), `reason` (its first reason code, if any), `attempts`, `busy`,
  `request_id` (the final attempt's) and `request_ids` (every attempt's, `busy` ones included). The ids match
  `request_id` in the events and traces, so calls pair with them exactly.
- `run.json`: the run's settings, start time `t0`, `deadline`, `killedAt` (kill run), caps and its metrics.

`request_id`, `request_ids`, `reason` and the trace's `request_id` exist in `sample-real/` only; the older `sample/`
runs were recorded before they were added.

`sample-real/` runs use the same harness and settings as the real-backend rows of the results (3 servers, shared
Postgres state, DuckDB data, 8 s; the kill run 15 s with a server killed at 5 s). To keep them small they were cut
with [`server/bench/trim-sample.ts`](../../server/bench/trim-sample.ts): a call is kept when its first attempt started
in the window (A / B / C: the first 3 s; kill run: 4 s to 11.5 s, which covers the kill and the reclaim), with all its
events and database calls; `slot_reclaimed` events in the window are kept too. Calls started before the window are
left out even while they still hold a slot, so `in_flight` in the events can be higher than the kept calls explain.
`run.json` records the window (`sample_window`); its `metrics` are of the whole run.

To replay one run: merge the `events-*.jsonl` files and sort by `ts`, then `server_id`, then `seq`. Everything in
these files is synthetic (bench clients `bench-<i>@corp.example` appear only as client numbers, never in events).
