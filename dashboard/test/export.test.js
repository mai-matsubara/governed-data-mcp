import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { exportStatic } from "../bench/export-static.mjs";

test("the static export needs nothing outside its folder", () => {
  const out = mkdtempSync(join(tmpdir(), "fleet-static-"));
  try {
    exportStatic(out);
    const m = JSON.parse(readFileSync(join(out, "runs/manifest.json"), "utf8"));
    assert.deepEqual(m.presets.map((p) => p.id), ["real-n100"]);
    assert.deepEqual(m.runs.map((r) => r.id).sort(), [...m.presets[0].runs].sort());
    for (const r of m.runs)
      for (const p of [r.run_json, r.calls, ...r.traces, ...r.events]) {
        assert.ok(!p.includes(".."), p);
        assert.ok(existsSync(join(out, "runs", p)), p);
      }
    for (const [, p] of readFileSync(join(out, "app.js"), "utf8").matchAll(/from "([^"]+)"/g)) assert.ok(existsSync(join(out, p)), p);
    assert.match(readFileSync(join(out, "index.html"), "utf8"), /content="runs\/manifest\.json"/);
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});
