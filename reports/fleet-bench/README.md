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

Each sample directory holds what one run wrote:

- `events-s0.jsonl` … `events-s2.jsonl`: the admission event log of each server (JSONL v1, schema in ADR 0014).
  Condition A has no fleet section, so its servers write no events.
- `trace-s0.jsonl` …: every database call as timed by the server process itself, independently of admission:
  `{"s": start ms, "e": end ms, "team": ...}` (epoch milliseconds). Use these for "how many ran at once".
- `calls.jsonl`: what each simulated client saw: `c` (client), `kind`, `team`, `high`, `s` / `e` (first attempt
  to final answer, epoch ms), `d` (final decision), `attempts`, `busy`.
- `run.json`: the run's settings, start time `t0`, `deadline`, `killedAt` (kill run), caps and its metrics.

To replay one run: merge the `events-*.jsonl` files and sort by `ts`, then `server_id`, then `seq`. Everything in
these files is synthetic (bench clients `bench-<i>@corp.example` appear only as client numbers, never in events).
