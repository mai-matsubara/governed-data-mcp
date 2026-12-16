import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Engine } from "./engine.js";
import { loadDirectory, type Directory } from "./identity.js";
import { loadPolicy } from "./policy.js";
import { Service } from "./service.js";
import { State } from "./state.js";

/** Repository root, whether running from src/ (tsx) or dist/src/ (built). */
function findRoot(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  return here.includes(`${"/dist/"}`) ? resolve(here, "..", "..", "..") : resolve(here, "..", "..");
}

export const ROOT = process.env.GDM_ROOT ?? findRoot();

export const paths = {
  data: process.env.GDM_DATA_DIR ?? join(ROOT, "data"),
  policy: process.env.GDM_POLICY ?? join(ROOT, "policy", "policy.yaml"),
  principals: process.env.GDM_PRINCIPALS ?? join(ROOT, "config", "principals.yaml"),
  state: process.env.GDM_STATE ?? join(ROOT, "var", "state.db"),
  keys: process.env.GDM_KEYS ?? join(ROOT, "var", "keys"),
};

export interface Runtime {
  service: Service;
  directory: Directory;
}

export async function openRuntime(): Promise<Runtime> {
  const policy = loadPolicy(paths.policy);
  // Ablation for the evaluation only: GDM_ABLATE=analyzer or role_database turns one layer off.
  const off = new Set((process.env.GDM_ABLATE ?? "").split(",").filter(Boolean));
  for (const x of off) if (!["analyzer", "role_database"].includes(x)) throw new Error(`GDM_ABLATE: unknown layer ${x}`);
  if (off.size) process.stderr.write(`governed-data-mcp: WARNING layer(s) off for evaluation: ${[...off].join(", ")}\n`);
  const engine = await Engine.create({
    policy,
    dataDir: paths.data,
    layers: { analyzer: !off.has("analyzer"), roleDatabase: !off.has("role_database") },
  });
  const state = new State(paths.state);
  return { service: new Service(engine, state), directory: loadDirectory(paths.principals, policy) };
}
