# Fleet admission benchmark (ADR 0014)

Three `gdm serve-http` processes sharing Postgres state; simulated clients (no model) in a closed loop for 8 s,
retrying `busy` up to 3 times. Caps: 10 for the fleet, finance 4 / analytics 3 / support 3. A: no fleet section;
B: caps; C: caps and priorities (20 % of clients high). Median over runs, range in brackets.

## Delay backend: every database call takes 200 ms more (real DuckDB behind it)

Runs per cell: 5.

| N | cond | success % | throughput q/s | peak in flight | cap violations | busy attempts % | queue wait p50 / p95 ms | exec p50 / p95 ms | high-priority completion p95 ms | all completion p95 ms |
|---:|---|---:|---:|---:|---:|---:|---|---|---:|---:|
| 1 | A | 100.0 | 4.1 (4.0–4.1) | 1 | – | 0.0 | 0 / 0 | 205 (203–206) / 207 (206–207) | 0 | 257 (252–259) |
| 1 | B | 100.0 | 3.9 (3.9–4.0) | 1 | 0 | 0.0 | 9 (9–11) / 20 (14–23) | 205 / 207 (206–207) | 0 | 270 (262–277) |
| 1 | C | 100.0 | 4.0 (3.9–4.0) | 1 | 0 | 0.0 | 9 (7–9) / 15 (15–17) | 205 (203–206) / 207 (205–207) | 0 | 262 (260–273) |
| 10 | A | 100.0 | 41.3 (40.4–41.3) | 10 | – | 0.0 | 0 / 0 | 202 (202–203) / 205 (204–207) | 262 (258–266) | 259 (258–262) |
| 10 | B | 100.0 | 38.8 | 10 | 0 | 0.0 | 15 / 21 (20–22) | 203 (202–203) / 206 (205–206) | 275 (271–281) | 276 (271–283) |
| 10 | C | 100.0 | 38.8 | 10 | 0 | 0.0 | 15 (15–16) / 22 (20–22) | 202 (202–203) / 206 (205–206) | 277 (274–281) | 276 (273–280) |
| 50 | A | 100.0 | 222.8 (220.8–225.0) | 50 | – | 0.0 | 0 / 0 | 201 / 202 | 241 (236–269) | 243 (237–254) |
| 50 | B | 100.0 | 45.0 (45.0–45.3) | 10 | 0 | 0.0 | 858 (856–872) / 896 (889–901) | 201 / 204 (203–204) | 1110 (1102–1133) | 1117 (1107–1133) |
| 50 | C | 100.0 | 45.0 (43.5–45.3) | 10 | 0 | 0.0 | 865 (854–880) / 1077 (1068–1092) | 201 / 204 (203–205) | 1104 (1090–1272) | 1293 (1284–1313) |
| 100 | A | 100.0 | 434.4 (430.3–442.5) | 100 | – | 0.0 | 0 / 0 | 200 (200–201) / 202 | 289 (276–306) | 285 (274–308) |
| 100 | B | 100.0 | 45.0 (45.0–45.5) | 10 | 0 | 1.1 (0.2–1.5) | 1909 (1902–1939) / 1948 (1942–1978) | 201 / 204 (203–204) | 2170 (2147–2195) | 2167 (2158–2195) |
| 100 | C | 100.0 | 45.0 (43.9–45.9) | 10 | 0 | 0.9 (0.2–2.0) | 1911 (1893–1934) / 1960 (1930–1980) | 201 / 204 (203–205) | 2197 (2174–2206) | 2181 (2147–2199) |

## Real backend, no injected delay (DuckDB in each server process, heavier queries)

| N | cond | success % | errors (timeouts) | throughput q/s | peak in flight | exec p50 / p95 ms | completion p95 ms |
|---:|---|---:|---:|---:|---:|---|---:|
| 10 | A | 100.0 | 0 | 255.5 (232.8–272.4) | 8 (8–9) | 1 / 61 (56–62) | 81 (81–88) |
| 10 | B | 100.0 | 0 | 153.1 (146.5–173.9) | 7 | 1 / 64 (55–65) | 366 (327–369) |
| 50 | A | 100.0 | 0 | 55.0 (51.6–55.4) | 34 (32–36) | 237 (165–245) / 1212 (1194–1214) | 1588 (1580–1603) |
| 50 | B | 100.0 | 0 | 178.5 (172.8–186.0) | 10 | 1 / 68 (58–70) | 471 (448–486) |
| 100 | A | 100.0 (99.7–100.0) | 0 (0–1) | 35.1 (34.6–35.8) | 62 (61–70) | 561 (346–654) / 2146 (2064–2171) | 4105 (3750–4223) |
| 100 | B | 100.0 | 0 | 161.9 (154.0–170.5) | 10 | 1 / 94 (91–95) | 1246 (1085–1678) |

## A server killed (SIGKILL) a third into a 20 s run, B, N = 50 (lease 6000 ms)

| runs | slots reclaimed | reclaimed after ms | throughput back to 90 % after ms | cap violations |
|---:|---:|---:|---:|---:|
| 5 | 6 (1–8) | 5915 (5856–6047) | 7000 (2000–7000) | 0 |

## Exploratory, after the acceptance runs: no aging within the wait (aging 2000 ms = max wait), N = 100

Not an acceptance run: it looks at why priorities did not help in C.

| cond | runs | high-priority completion p95 ms | low completion p95 ms | busy attempts % | success % |
|---|---:|---:|---:|---:|---:|
| B | 3 | 2195 (2181–2219) | 2191 (2177–2216) | 0.9 (0.4–1.1) | 100.0 |
| C | 3 | 1533 (1524–1594) | 2266 (2249–4895) | 6.7 (6.7–8.0) | 100.0 |

## Acceptance criteria (fixed in ADR 0014 before measuring)

| Criterion | Measured | Met |
|---|---|---|
| cap violations, global and every team, B and C, every N, every run (and the kill runs) | 0 | yes |
| condition A at N ≥ 50 exceeds the global cap | peaks 50–100 | yes |
| success rate after retries, B and C, N ≤ 50 | min 100.0 % | yes |
| throughput, B at N ≥ 50, ≥ 90 % of cap ÷ exec time (exec p50 per run) | median 90.5 %, min 90.5 % | yes |
| queue wait p95, B and C | max 1980 ms | yes |
| exec p95 on the real backend, B at N = 100 vs N = 10 within 20 % (DuckDB; see deviations) | 64 → 94 ms | **no** |
| high-priority completion p95, C vs B, N = 100: ≤ 50 % | 2197 vs 2170 ms (101 %) | **no** |
| low priority in C, N = 100: admitted > 0, no wait beyond max_wait + 100 ms | low allowed min 359, max wait 2012 ms | yes |
| killed server: its slots free within lease + 1 s, 0 violations | max 6047 ms | yes |
| killed server: throughput back to ≥ 90 % within lease + 2 s | max 7000 ms | yes |
| added latency at N = 1 (B vs A), p50, Postgres state: ≤ 15 ms | 9.0 ms (242 → 251) | yes |
