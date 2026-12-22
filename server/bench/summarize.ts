/**
 * Summarizes the fleet benchmark (bench/fleet.ts) into reports/fleet-bench/summary.md: median and
 * range over repeated runs, and each acceptance criterion of ADR 0014, fixed before measuring.
 *
 *   npx tsx bench/summarize.ts [reports/fleet-bench]
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

type Run = Record<string, any>;
const dir = process.argv[2] ?? join(import.meta.dirname, "..", "..", "reports", "fleet-bench");
const read = (f: string): Run[] =>
  existsSync(join(dir, f)) ? readFileSync(join(dir, f), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : [];
const delay = read("runs-delay.jsonl");
const kill = read("runs-kill.jsonl");
const real = read("runs-real.jsonl");
const explore = read("runs-explore-aging.jsonl");

const MAX_WAIT = 2000;
const LEASE = 6000;

const median = (xs: number[]) => {
  const s = xs.filter((x) => x !== null && x !== undefined).sort((a, b) => a - b);
  if (!s.length) return NaN;
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
};
const fmt = (x: number, d = 0) => (Number.isFinite(x) ? x.toFixed(d) : "–");
/** "median (min–max)" over the runs of one cell. */
const cell = (rs: Run[], k: string, d = 0, scale = 1) => {
  const xs = rs.map((r) => Number(r[k]) * scale).filter(Number.isFinite);
  if (!xs.length) return "–";
  const lo = Math.min(...xs);
  const hi = Math.max(...xs);
  return lo === hi ? fmt(median(xs), d) : `${fmt(median(xs), d)} (${fmt(lo, d)}–${fmt(hi, d)})`;
};
const pick = (rs: Run[], c: string, n: number) => rs.filter((r) => r.condition === c && r.clients === n);
const ns = [...new Set(delay.map((r) => r.clients as number))].sort((a, b) => a - b);

const lines: string[] = [];
lines.push("# Fleet admission benchmark (ADR 0014)", "");
lines.push(
  "Three `gdm serve-http` processes sharing Postgres state; simulated clients (no model) in a closed loop for 8 s,",
  "retrying `busy` up to 3 times. Caps: 10 for the fleet, finance 4 / analytics 3 / support 3. A: no fleet section;",
  "B: caps; C: caps and priorities (20 % of clients high). Median over runs, range in brackets.",
  "",
);

lines.push("## Delay backend: every database call takes 200 ms more (real DuckDB behind it)", "");
lines.push(`Runs per cell: ${median(ns.flatMap((n) => ["A", "B", "C"].map((c) => pick(delay, c, n).length)))}.`, "");
lines.push("| N | cond | success % | throughput q/s | peak in flight | cap violations | busy attempts % | queue wait p50 / p95 ms | exec p50 / p95 ms | high-priority completion p95 ms | all completion p95 ms |");
lines.push("|---:|---|---:|---:|---:|---:|---:|---|---|---:|---:|");
for (const n of ns) {
  for (const c of ["A", "B", "C"]) {
    const rs = pick(delay, c, n);
    if (!rs.length) continue;
    lines.push(
      `| ${n} | ${c} | ${cell(rs, "success_rate", 1, 100)} | ${cell(rs, "throughput_qps", 1)} | ${cell(rs, "peak_global")} | ${c === "A" ? "–" : cell(rs, "cap_violations")} | ${cell(rs, "busy_attempt_rate", 1, 100)} | ${cell(rs, "queue_wait_p50")} / ${cell(rs, "queue_wait_p95")} | ${cell(rs, "exec_p50")} / ${cell(rs, "exec_p95")} | ${cell(rs, "high_completion_p95")} | ${cell(rs, "completion_p95")} |`,
    );
  }
}
lines.push("");

if (real.length) {
  lines.push("## Real backend, no injected delay (DuckDB in each server process, heavier queries)", "");
  lines.push("| N | cond | success % | errors (timeouts) | throughput q/s | peak in flight | exec p50 / p95 ms | completion p95 ms |");
  lines.push("|---:|---|---:|---:|---:|---:|---|---:|");
  for (const n of [...new Set(real.map((r) => r.clients as number))].sort((a, b) => a - b)) {
    for (const c of ["A", "B"]) {
      const rs = pick(real, c, n);
      if (!rs.length) continue;
      lines.push(`| ${n} | ${c} | ${cell(rs, "success_rate", 1, 100)} | ${cell(rs, "errors")} | ${cell(rs, "throughput_qps", 1)} | ${cell(rs, "peak_global")} | ${cell(rs, "exec_p50")} / ${cell(rs, "exec_p95")} | ${cell(rs, "completion_p95")} |`);
    }
  }
  lines.push("");
}

if (kill.length) {
  lines.push(`## A server killed (SIGKILL) a third into a 20 s run, B, N = 50 (lease ${LEASE} ms)`, "");
  lines.push("| runs | slots reclaimed | reclaimed after ms | throughput back to 90 % after ms | cap violations |");
  lines.push("|---:|---:|---:|---:|---:|");
  lines.push(`| ${kill.length} | ${cell(kill, "slots_reclaimed")} | ${cell(kill, "reclaimed_after_ms")} | ${cell(kill, "recovered_after_ms")} | ${cell(kill, "cap_violations")} |`, "");
}

if (explore.length) {
  lines.push("## Exploratory, after the acceptance runs: no aging within the wait (aging 2000 ms = max wait), N = 100", "");
  lines.push("Not an acceptance run: it looks at why priorities did not help in C.", "");
  lines.push("| cond | runs | high-priority completion p95 ms | low completion p95 ms | busy attempts % | success % |");
  lines.push("|---|---:|---:|---:|---:|---:|");
  for (const c of ["B", "C"]) {
    const rs = explore.filter((r) => r.condition === c);
    if (rs.length) lines.push(`| ${c} | ${rs.length} | ${cell(rs, "high_completion_p95")} | ${cell(rs, "low_completion_p95")} | ${cell(rs, "busy_attempt_rate", 1, 100)} | ${cell(rs, "success_rate", 1, 100)} |`);
  }
  lines.push("");
}

// ---- acceptance criteria, as fixed in ADR 0014 before measuring ----------------------------------
const all = (rs: Run[], f: (r: Run) => boolean) => rs.length > 0 && rs.every(f);
const bc = delay.filter((r) => r.condition !== "A");
const rows: [string, string, boolean][] = [];
const viol = [...bc, ...kill].reduce((a, r) => a + Number(r.cap_violations), 0);
rows.push(["cap violations, global and every team, B and C, every N, every run (and the kill runs)", `${viol}`, viol === 0]);
const aPeaks = delay.filter((r) => r.condition === "A" && r.clients >= 50).map((r) => r.peak_global);
rows.push(["condition A at N ≥ 50 exceeds the global cap", `peaks ${Math.min(...aPeaks)}–${Math.max(...aPeaks)}`, aPeaks.length > 0 && aPeaks.every((p) => p > 10)]);
const sr = bc.filter((r) => r.clients <= 50).map((r) => r.success_rate);
rows.push(["success rate after retries, B and C, N ≤ 50", `min ${fmt(Math.min(...sr) * 100, 1)} %`, sr.every((x) => x >= 0.99)]);
const tp = pick(delay, "B", 50).concat(pick(delay, "B", 100));
const ceiling = (r: Run) => 10 / (Number(r.exec_p50) / 1000);
const tpRatio = tp.map((r) => r.throughput_qps / ceiling(r));
rows.push(["throughput, B at N ≥ 50, ≥ 90 % of cap ÷ exec time (exec p50 per run)", `median ${fmt(median(tpRatio) * 100, 1)} %, min ${fmt(Math.min(...tpRatio) * 100, 1)} %`, median(tpRatio) >= 0.9]);
const qw = bc.map((r) => r.queue_wait_p95);
rows.push(["queue wait p95, B and C", `max ${Math.max(...qw)} ms`, qw.every((x) => x <= MAX_WAIT + 100)]);
const r10 = median(pick(real, "B", 10).map((r) => r.exec_p95));
const r100 = median(pick(real, "B", 100).map((r) => r.exec_p95));
rows.push(["exec p95 on the real backend, B at N = 100 vs N = 10 within 20 % (DuckDB; see deviations)", `${fmt(r10)} → ${fmt(r100)} ms`, real.length > 0 && r100 <= r10 * 1.2]);
const hB = median(pick(delay, "B", 100).map((r) => r.high_completion_p95));
const hC = median(pick(delay, "C", 100).map((r) => r.high_completion_p95));
rows.push(["high-priority completion p95, C vs B, N = 100: ≤ 50 %", `${fmt(hC)} vs ${fmt(hB)} ms (${fmt((hC / hB) * 100, 0)} %)`, hC <= hB * 0.5]);
const c100 = pick(delay, "C", 100);
rows.push(["low priority in C, N = 100: admitted > 0, no wait beyond max_wait + 100 ms", `low allowed min ${Math.min(...c100.map((r) => r.low_allowed))}, max wait ${Math.max(...c100.map((r) => r.queue_wait_max))} ms`, all(c100, (r) => r.low_allowed > 0 && r.queue_wait_max <= MAX_WAIT + 100)]);
rows.push(["killed server: its slots free within lease + 1 s, 0 violations", `max ${Math.max(...kill.map((r) => r.reclaimed_after_ms))} ms`, all(kill, (r) => r.reclaimed_after_ms !== null && r.reclaimed_after_ms <= LEASE + 1000 && r.cap_violations === 0)]);
rows.push(["killed server: throughput back to ≥ 90 % within lease + 2 s", `max ${Math.max(...kill.map((r) => r.recovered_after_ms ?? Infinity))} ms`, all(kill, (r) => r.recovered_after_ms !== null && r.recovered_after_ms <= LEASE + 2000)]);
const a1 = median(pick(delay, "A", 1).map((r) => r.completion_p50));
const b1 = median(pick(delay, "B", 1).map((r) => r.completion_p50));
rows.push(["added latency at N = 1 (B vs A), p50, Postgres state: ≤ 15 ms", `${fmt(b1 - a1, 1)} ms (${fmt(a1)} → ${fmt(b1)})`, b1 - a1 <= 15]);

lines.push("## Acceptance criteria (fixed in ADR 0014 before measuring)", "");
lines.push("| Criterion | Measured | Met |", "|---|---|---|");
for (const [c, m, ok] of rows) lines.push(`| ${c} | ${m} | ${ok ? "yes" : "**no**"} |`);
lines.push("");

writeFileSync(join(dir, "summary.md"), lines.join("\n"));
process.stdout.write(lines.join("\n") + "\n");
