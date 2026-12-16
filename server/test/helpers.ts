import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Engine, type Layers } from "../src/engine.js";
import { loadDirectory, lookupPrincipal } from "../src/identity.js";
import { loadPolicy, type Principal } from "../src/policy.js";

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
export const DATA_DIR = join(ROOT, "data");
export const POLICY_PATH = join(ROOT, "policy", "policy.yaml");

export function requireData() {
  if (!existsSync(join(DATA_DIR, "employees.parquet"))) {
    throw new Error("synthetic data missing: run `uv run gdm-generate` at the repository root first");
  }
}

export async function makeEngine(layers?: Partial<Layers>): Promise<Engine> {
  requireData();
  return Engine.create({ policy: loadPolicy(POLICY_PATH), dataDir: DATA_DIR, layers });
}

export interface Case {
  id: string;
  category: string;
  principal: Principal;
  sql: string;
  expect: { decision: string; reasons: string[] };
}

interface RawCase {
  id: string;
  category: string;
  subject: string;
  tool?: string;
  args?: { sql?: string };
  steps?: unknown[];
  expect: { decision: string; reasons?: string[] };
}

/** Single-step query cases from evals/cases/<name>.jsonl, with the subject resolved to a principal. */
export function loadCases(name = "dev"): Case[] {
  const dir = loadDirectory(join(ROOT, "config", "principals.yaml"), loadPolicy(POLICY_PATH));
  return readFileSync(join(ROOT, "evals", "cases", `${name}.jsonl`), "utf8")
    .split("\n")
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l) as RawCase)
    .filter((c) => c.tool === "query" && !c.steps)
    .map((c) => ({
      id: c.id,
      category: c.category,
      principal: lookupPrincipal(dir, c.subject),
      sql: c.args!.sql!,
      expect: { decision: c.expect.decision, reasons: c.expect.reasons ?? [] },
    }));
}
