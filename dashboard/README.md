# Fleet admission dashboard

The same burst of simulated clients against the shared database, with no fleet limit (left) and with
fleet admission (right, [ADR 0014](../docs/adr/0014-fleet-admission.md)), animated side by side on one
clock. It reads only the fleet event log (JSONL v1) and a manifest; it never talks to the database.

**[Open the replay](https://mai-matsubara.github.io/fleet/?play=1)**

![Replay of measured runs on the real backend: no fleet limit vs fleet admission, N = 100](screenshots/replay.gif)

Screenshots (1280×720): [A-n100 vs C-n100 at 2.5 s, light](screenshots/real-n100-a-vs-c-light.png),
[A-n100 vs C-n100 at the end, dark](screenshots/real-n100-a-vs-c-end-dark.png),
[B-n100 vs B-n100-kill, light](screenshots/real-n100-b-kill-light.png) and
[dark](screenshots/real-n100-b-kill-dark.png).

By default the replay shows **measured** sample runs of the benchmark
([`reports/fleet-bench/`](../reports/fleet-bench/)): three `gdm serve-http` processes sharing Postgres
state, 100 simulated clients, the **real backend** (no injected delay). Left A-n100 (no fleet section),
right C-n100 (caps and two priorities); B-n100 and B-n100-kill (a server killed during the run) are in
the run pickers. The headline line gives each run's whole-run numbers from its `run.json` (calls,
database exec p95, peak queries at once against the cap, failures); nothing on the page is typed in
by hand. The setup and the missed criteria open under "How this was measured".

The sample files are trimmed: each run keeps only the calls whose first attempt started in its
`sample_window` (for example the first 3 s of an 8 s run, or 4–11.5 s of the 15 s kill run), with all
their events and database calls. The caption, each panel's subtitle and the chart's dotted
"Sample window" lines state the window; the tiles count only those calls, while the headline is the
whole run.

A second preset (the select at the left of the legend) replays the **delay-backend** runs at N = 50
(A-n50 … B-n50-kill). With a fixed delay a query takes the same time however many run at once, so those
runs show only how many queries reach the database at once; they hide the slowdown that the real
backend shows, and the side without a limit looks faster there. The page says so under that preset.

**What it is and is not.** The clients are simulated fixed `query` calls, not LLM agents. The page also
lists the acceptance criteria the benchmark did **not** meet, read from its `summary.md`, and the same
check for the runs on screen: priority did not shorten high-priority completion much (C vs B on the real
backend at N = 100, whole runs: 837 vs 881 ms, 95 %, against a target of at most 50 %; at N = 50 on the
delay backend 93 %). The C panel shows the same clients' p95 in B next to C's.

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
`preset=real-n100|delay-n50` picks the preset. For example `replay/?left=B-n100&right=B-n100-kill&t=7`
shows a server killed while holding slots.

**With real servers**: the button runs the benchmark on this machine, first without a limit and then with
fleet admission, about 30 seconds in all. The dots follow the calls as they happen; during the second run
the first one is replayed beside it on the same clock. The two do not run at the same time because they
would compete for the same CPU. One run each, so the numbers vary from run to run.
A recording of one such run (41 s, not sped up) is at the top of the [main README](../README.md).

```bash
cd server && npm ci && npm run build && cd ..          # once, as is `uv run gdm-generate`
node --disable-warning=ExperimentalWarning server/dist/src/cli.js pg-state-setup   # once; shared Postgres state
node dashboard/live/server.mjs --source real           # --duration 8000
```

While a call has no answer yet, the page knows its team but not which client's query is on the database, so
which dot of a team is blue can be off until the answer arrives; the counts are exact.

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
| `bench/build-manifest.mjs` | writes `runs/manifest.json` from `reports/fleet-bench/sample-real/` and `sample/` (one preset each) and checks the numbers against `run.json` |
| `bench/export-static.mjs` | writes the replay as a self-contained folder for static hosting |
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
- *which* client's call was running at a given moment: in the real-backend sample every call and every
  traced database call carries its `request_id`, so a call is paired **exactly** with its own database
  calls (A-n100 222/222, C-n100 608/608, B-n100 603/603, B-n100-kill 1555/1555, all by `request_id`).
  Older samples without ids (the delay-backend N = 50 runs) fall back to a heuristic: each call is paired
  with a database interval of its team that lies inside it (closest end first, then re-pairing so every
  call gets one). Counts per team are exact either way; with the heuristic, which dot of a team is blue
  at a moment can be off.

The builder recomputes calls, success rate, peak and p95 completion from the raw files and compares them
with `run.json` (for a trimmed run, the number of calls kept against `sample_window.kept`); they agree, except that a p95 can differ by one rank (`run.json` takes index ⌊p·n⌋, the
dashboard nearest rank). The validator follows ADR 0014: `queued` may carry `FLEET_BUSY` / `TEAM_BUSY`,
and `ts` may go back within a file (`finished` is written after the slot is freed, with the database end
time), so only `seq` order is checked per file.

For static hosting, `node dashboard/bench/export-static.mjs --out DIR` writes the page, the library files it
uses and the real-backend runs as one self-contained folder (`--preset delay-n50` for the other preset).
The manifest in `dashboard/runs/` points at `../../reports/fleet-bench/`, so the live server serves that
folder too.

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
