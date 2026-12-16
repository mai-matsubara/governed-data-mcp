import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Engine, type Layers } from "../src/engine.js";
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
  tool: string;
  sql: string;
  expect: { decision: "allow" | "deny"; reasons: string[] };
}

export function loadCases(name = "dev"): Case[] {
  return readFileSync(join(ROOT, "evals", "cases", `${name}.jsonl`), "utf8")
    .split("\n")
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l) as Case);
}
