#!/usr/bin/env node
// Check event logs against JSONL v1: every line, and seq/ts order within each file.
//
//   node dashboard/fixtures/validate.mjs path/to/manifest.json    (every run it lists)
//   node dashboard/fixtures/validate.mjs a.jsonl b.jsonl ...
// Exits 1 if any line is invalid.

import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { checkFileOrder, parseJsonl } from "../lib/schema.js";

const args = process.argv.slice(2);
if (!args.length) {
  console.error("usage: validate.mjs <manifest.json | file.jsonl ...>");
  process.exit(2);
}
let files = [];
for (const a of args) {
  if (a.endsWith(".json")) {
    const m = JSON.parse(readFileSync(a, "utf8"));
    for (const run of m.runs) files.push(...run.events.map((p) => resolve(dirname(a), p)));
  } else files.push(a);
}

let bad = 0;
let total = 0;
for (const f of files) {
  const { events, errors } = parseJsonl(readFileSync(f, "utf8"));
  const order = checkFileOrder(events);
  total += events.length + errors.length;
  bad += errors.length + order.length;
  for (const e of errors.slice(0, 5)) console.error(`${f}:${e.line}: ${e.errors.join("; ")}`);
  for (const e of order.slice(0, 5)) console.error(`${f}: ${e}`);
  console.log(`${errors.length || order.length ? "FAIL" : "ok  "} ${f} (${events.length} lines)`);
}
console.log(`${total} lines in ${files.length} files, ${bad} problems`);
process.exit(bad ? 1 : 0);
