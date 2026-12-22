/**
 * Cuts a sample run (a directory written by `fleet.ts --sample`) down to a time window, so it is
 * small enough to commit. A call is kept when its first attempt started inside the window; with it
 * go every admission event and database call of all its attempts (matched by request_id), so each
 * kept call is complete. Calls started before the window are left out even while they still hold a
 * slot, so `in_flight` in the kept events can be higher than what the kept calls alone explain.
 * `slot_reclaimed` events inside the window are kept. The metrics in run.json stay those of the
 * whole run; the window is recorded next to them.
 *
 *   npx tsx bench/trim-sample.ts FROM_DIR TO_DIR START_MS END_MS   (offsets from the run's t0)
 */
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const [from, to, a, b] = process.argv.slice(2);
if (!from || !to || a === undefined || b === undefined) throw new Error("usage: trim-sample.ts FROM_DIR TO_DIR START_MS END_MS");
const run = JSON.parse(readFileSync(join(from, "run.json"), "utf8")) as Record<string, any>;
const ws = run.t0 + Number(a);
const we = run.t0 + Number(b);
const lines = (f: string) =>
  readFileSync(join(from, f), "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => [l, JSON.parse(l)] as [string, Record<string, any>]);

const calls = lines("calls.jsonl").filter(([, c]) => c.s >= ws && c.s < we);
const ids = new Set(calls.flatMap(([, c]) => c.request_ids as string[]));
mkdirSync(to, { recursive: true });
writeFileSync(join(to, "calls.jsonl"), calls.map(([l]) => l).join("\n") + "\n");
const counts: Record<string, number> = { calls: calls.length };
for (const f of readdirSync(from).filter((f) => f.startsWith("events-") || f.startsWith("trace-"))) {
  const kept = lines(f).filter(([, x]) => {
    if (ids.has(x.request_id)) return true;
    if (x.event === "slot_reclaimed") {
      const t = Date.parse(x.ts);
      return t >= ws && t < we;
    }
    return false;
  });
  counts[f.replace(".jsonl", "")] = kept.length;
  writeFileSync(join(to, f), kept.length ? kept.map(([l]) => l).join("\n") + "\n" : "");
}
run.sample_window = {
  start_ms: Number(a),
  end_ms: Number(b),
  note: "calls whose first attempt started in [t0+start_ms, t0+end_ms), with all their events and database calls; metrics are of the whole run",
  kept: counts,
};
writeFileSync(join(to, "run.json"), JSON.stringify(run, null, 2) + "\n");
