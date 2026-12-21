# Fleet admission dashboard

The same burst of simulated clients against the shared database, with no fleet limit (left) and with
fleet admission (right, [ADR 0014](../docs/adr/0014-fleet-admission.md)), animated side by side on one
clock. It reads only the fleet event log (JSONL v1) and a manifest; it never talks to the database.

![Replay: no fleet limit vs fleet admission](screenshots/replay-a-vs-c-dark.png)

**What it is not.** The clients are simulated fixed `query` calls, not LLM agents. Until the benchmark
runs exist, the data is a **synthetic fixture** made by a model of the database
([`lib/sim.js`](lib/sim.js)): a processor-sharing stand-in, 200 ms per query alone, slower once more than
10 run at once, with a 5 s statement timeout. The page says so on screen (caption and badge), reading
it from the manifest. Numbers from the fixture illustrate the mechanism; they are not measurements.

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
| `fixtures/generate.mjs` | writes `fixtures/synthetic/` (runs A, B, C, C-kill; seed 7) |
| `fixtures/validate.mjs` | checks every line of every file a manifest lists |
| `live/server.mjs` | static files, `/api/stream` (SSE), `/api/burst`, `/api/kill` |

```bash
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
