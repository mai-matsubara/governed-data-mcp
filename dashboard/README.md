# Fleet admission dashboard

The same burst of simulated clients against the shared database, with no fleet limit (left) and with
fleet admission (right, [ADR 0014](../docs/adr/0014-fleet-admission.md)), animated side by side on one
clock. It reads only the fleet event log (JSONL v1) and a manifest; it never talks to the database.

![Replay of measured runs: no fleet limit vs fleet admission, N = 50](screenshots/measured-a-vs-c-light.png)

By default the replay shows **measured** sample runs of the benchmark
([`reports/fleet-bench/`](../reports/fleet-bench/)): three `gdm serve-http` processes sharing Postgres
state, 50 simulated clients, the delay backend (every database call 200 ms longer, real DuckDB behind it).
Left A-n50 (no fleet section), right C-n50 (caps and two priorities); B-n50 and B-n50-kill (a server
killed at 4 s) are in the run pickers.

**What it is and is not.** The clients are simulated fixed `query` calls, not LLM agents. With the delay
backend a query takes the same time however many run at once, so the side without a limit is not slowed
down; what the limit changes is how many queries reach the database at once (peak 50 vs 10). The page
also lists the acceptance criteria the benchmark did **not** meet, read from its `summary.md`: in
particular, priority did not shorten high-priority completion (C ≈ B). The C panel shows the same
clients' p95 in B next to C's.

The synthetic fixture ([`fixtures/synthetic/`](fixtures/synthetic/), made by a model in
[`lib/sim.js`](lib/sim.js)) is only a fallback, and the live mode's simulator uses the same model; both
are labelled "not measured" on the page.

## Run it

Node 22 or later; no dependencies, no build step.

```bash
node dashboard/live/server.mjs
```

- Live: http://127.0.0.1:8765/ — set the number of clients (10–100), **Start burst**, and **Kill one
  server** while it runs. The simulator writes the event files in real time under `var/dashboard-live/`
  and the server tails them and streams the lines over server-sent events, the same path real servers'
  files will take.
- Replay: http://127.0.0.1:8765/replay/ — any static server works too (the page loads its files with
  `fetch`, so it needs HTTP, not `file://`); it runs offline and on GitHub Pages as plain files.

Replay controls: play/pause (space), 1× / 4×, scrub (arrow keys step 0.5 s), and a run picker per side.
URL parameters: `manifest`, `left`, `right`, `t` (seconds), `speed`, `play=1`, `theme=light|dark`.
For example `replay/?left=C&right=C-kill&t=9` shows a server killed while holding slots.

To tail real servers' files instead of the simulator:

```bash
node dashboard/live/server.mjs --source files --manifest var/fleet/manifest.json
```

## Files

| Path | What |
|---|---|
| `replay/` | the page: `index.html`, `app.js`, `style.css` (used by both modes) |
| `lib/schema.js` | the JSONL v1 check, one line at a time |
| `lib/model.js` | events → per-client state, database concurrency, summary metrics |
| `lib/sim.js`, `lib/manifest.js` | the seeded simulation and how a run is written to disk |
| `lib/bench.js` | adapter: a benchmark sample run (run.json, calls, traces, events) → the replay's model |
| `bench/build-manifest.mjs` | writes `runs/manifest.json` from `reports/fleet-bench/sample/` and checks the numbers against `run.json` |
| `fixtures/generate.mjs` | writes `fixtures/synthetic/` (runs A, B, C, C-kill; seed 7): fallback only |
| `fixtures/validate.mjs` | checks every line of every file a manifest lists |
| `live/server.mjs` | static files, `/api/stream` (SSE), `/api/burst`, `/api/kill` |

```bash
node dashboard/bench/build-manifest.mjs
node dashboard/fixtures/generate.mjs --seed 7 --clients 100 --calls 3
node dashboard/fixtures/validate.mjs dashboard/fixtures/synthetic/manifest.json
node --test "dashboard/test/*.test.js"
```

## The manifest

The page shows what a manifest lists; paths are relative to it. Real runs replace the fixture by
writing a manifest in the same format and pointing the page at it (`?manifest=…`, or the
`<meta name="manifest">` in `replay/index.html`).

```jsonc
{
  "format": "gdm-fleet-dashboard/1",
  "title": "…",
  "synthetic": false,                 // true shows the "not measured" badge
  "note": "…",                        // shown on hover over the badge
  "reference_fleet": { … },           // caps drawn (dashed, "not enforced") on runs without admission
  "default_pair": ["A", "C"],
  "runs": [{
    "id": "C", "label": "Fleet admission: caps and two priorities", "condition": "C",
    "run_id": "…", "started_at": "2026-…Z",     // t = 0 of the replay
    "clients": 100, "servers": ["s1", "s2", "s3"],
    "client_policy": { "kind": "simulated", "description": "…", "calls_per_client": 3, "max_retries": 3 },
    "backend": { "kind": "delay|postgres|duckdb|model", "description": "…", "delay_ms": 200 },
    "fleet": { "max_concurrent_queries": 10, "teams": { "finance": { "max_concurrent_queries": 4 }, … }, … } | null,
    "events": ["C/events-s1.jsonl", "C/events-s2.jsonl", "C/events-s3.jsonl"],
    "client_map": "C/clients.jsonl",           // optional: {request_id, client, call, attempt, server_id}
    "marks": [{ "ts": "…", "kind": "server_killed", "server_id": "s2", "label": "Server s2 killed" }]
  }],
  "live": { "burst_command": "…", "kill_command": "…" }   // optional, --source files only
}
```

Caps (global and per team) are read from each run's `fleet`, never hard-coded. `fleet` is the run's
`policy.yaml` `fleet.database` section as JSON; `null` means admission was off.

## Benchmark runs: what is exact and what is matched

The benchmark's files are read as they are (JSONL v1 unchanged); [`lib/bench.js`](lib/bench.js) combines them:

- database concurrency, overall and per team, and exec times: from the servers' traces (`trace-s*.jsonl`),
  so condition A, which writes no events, is drawn from the same source as B and C;
- calls, success, latency and the urgent clients: from `calls.jsonl` (exact);
- queue waits, slots and reclaimed slots: from the events;
- *which* client's call was running at a given moment is **matched**: neither `calls.jsonl` nor the events
  carry the other's id, so each call is paired with a database interval of its team that lies inside it
  (closest end first, then re-pairing so every call gets one). Counts per team are exact; which dot of a
  team is blue at a moment can be off. In the sample every call was paired (920/920, 230/230, 228/228, 472/472).

The builder recomputes calls, success rate, peak and p95 completion from the raw files and compares them
with `run.json`; they agree, except that a p95 can differ by one rank (`run.json` takes index ⌊p·n⌋, the
dashboard nearest rank). The validator follows ADR 0014: `queued` may carry `FLEET_BUSY` / `TEAM_BUSY`,
and `ts` may go back within a file (`finished` is written after the slot is freed, with the database end
time), so only `seq` order is checked per file.

For GitHub Pages, publish the repository root (the manifest in `dashboard/runs/` points at
`../../reports/fleet-bench/sample/`). The live server serves `reports/fleet-bench/` for the same reason.

## How the numbers are computed

- **Database concurrency** from `started` / `finished`, merged across servers' files, not from
  `in_flight`: a run without admission has no slots, and each server only knows its own calls.
- **A call** is a client's first attempt and its retries (needs the client map; without it each request
  is its own call). It succeeded if an attempt finished `ok`; it failed if its last attempt ended
  `busy` (timed out or rejected) after the last retry, `finished` with `error` (the statement timeout in
  the fixture), or was lost with a killed server.
- **Latency** per successful call: first attempt's `requested` to the `finished` that succeeded, so it
  includes queue waits and retries. Percentiles are nearest-rank.
- **Queue wait** from `queue_wait_ms` on `admitted` / `timed_out` / `rejected`; **exec** from
  `exec_ms` on `finished`.
- **Slots held** (drawn only when a server was killed): queries running plus the slots of the dead
  server's queries until their `slot_reclaimed`.
