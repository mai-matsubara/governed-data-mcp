// Writes the replay as a self-contained folder for static hosting: the page, the two lib files it
// uses, and one preset's sample runs. Files are copied as they are; only paths are rewritten.
//   node dashboard/bench/export-static.mjs --out ../site/fleet [--preset real-n100]
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const DASHBOARD = join(dirname(fileURLToPath(import.meta.url)), "..");
const LIB = ["schema.js", "model.js", "bench.js"];

function replaced(text, from, to, what) {
  if (!text.includes(from)) throw new Error(`${what}: ${from} not found`);
  return text.replaceAll(from, to);
}

/** The manifest with one preset's runs, its sample files moved to `runs/<run id>/`, and the copies to make. */
export function staticManifest(manifest, presetId) {
  const preset = manifest.presets.find((p) => p.id === presetId);
  if (!preset) throw new Error(`no preset ${presetId}`);
  const copies = [];
  const runs = manifest.runs
    .filter((r) => preset.runs.includes(r.id))
    .map((r) => {
      const move = (p) => {
        const to = `${r.id}/${basename(p)}`;
        copies.push([p, to]);
        return to;
      };
      return { ...r, run_json: move(r.run_json), calls: move(r.calls), traces: r.traces.map(move), events: r.events.map(move) };
    });
  return {
    manifest: {
      ...manifest,
      default_pair: preset.pair,
      presets: [preset],
      preset_findings: (manifest.preset_findings ?? []).filter((f) => f.preset === presetId),
      runs,
    },
    copies,
  };
}

export function exportStatic(out, presetId = "real-n100") {
  const src = join(DASHBOARD, "runs");
  const { manifest, copies } = staticManifest(JSON.parse(readFileSync(join(src, "manifest.json"), "utf8")), presetId);
  for (const d of ["lib", ...manifest.runs.map((r) => join("runs", r.id))]) mkdirSync(join(out, d), { recursive: true });
  const read = (p) => readFileSync(join(DASHBOARD, p), "utf8");
  writeFileSync(join(out, "index.html"), replaced(read("replay/index.html"), "../runs/manifest.json", "runs/manifest.json", "index.html"));
  writeFileSync(join(out, "app.js"), replaced(read("replay/app.js"), '"../lib/', '"./lib/', "app.js"));
  copyFileSync(join(DASHBOARD, "replay/style.css"), join(out, "style.css"));
  for (const f of LIB) copyFileSync(join(DASHBOARD, "lib", f), join(out, "lib", f));
  for (const [from, to] of copies) copyFileSync(join(src, from), join(out, "runs", to));
  writeFileSync(join(out, "runs/manifest.json"), JSON.stringify(manifest, null, 1) + "\n");
  return copies.length;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { values } = parseArgs({ options: { out: { type: "string" }, preset: { type: "string", default: "real-n100" } } });
  if (!values.out) throw new Error("--out DIR is required");
  console.log(`${values.out}: ${exportStatic(resolve(values.out), values.preset)} sample files copied`);
}
