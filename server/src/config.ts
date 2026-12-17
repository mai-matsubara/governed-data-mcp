import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Engine } from "./engine.js";
import { loadDirectory, type Directory } from "./identity.js";
import { loadPolicy } from "./policy.js";
import { Service } from "./service.js";
import { State } from "./state.js";
import type { Store } from "./store.js";
import { PostgresStore, readStateUrl } from "./pgstate.js";
import { PostgresBackend, readGatewayUrl } from "./pg.js";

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
  // GDM_BACKEND=postgres: layer 2 is the database's own grants and row-level security (pg.ts).
  const backendName = process.env.GDM_BACKEND ?? "duckdb";
  if (!["duckdb", "postgres"].includes(backendName)) throw new Error(`GDM_BACKEND: unknown backend ${backendName}`);
  if (backendName === "postgres" && off.has("role_database")) {
    throw new Error("GDM_ABLATE=role_database applies to the DuckDB backend only");
  }
  const backend = backendName === "postgres" ? new PostgresBackend(readGatewayUrl(join(paths.keys, "pg-gateway.json"))) : undefined;
  const engine = await Engine.create({
    policy,
    dataDir: paths.data,
    layers: { analyzer: !off.has("analyzer"), roleDatabase: !off.has("role_database") },
    backend,
  });
  const state = openStore();
  return { service: new Service(engine, state), directory: loadDirectory(paths.principals, policy) };
}

/**
 * Where requests, refunds, quotas and the audit log live. GDM_STATE_STORE=postgres shares them
 * between servers (ADR 0011); the default is one SQLite file (GDM_STATE).
 */
export function openStore(): Store {
  const kind = process.env.GDM_STATE_STORE ?? "sqlite";
  if (kind === "sqlite") return new State(paths.state);
  if (kind === "postgres") return new PostgresStore(readStateUrl(join(paths.keys, "pg-state.json")), process.env.GDM_STATE_SCHEMA ?? "gdm_state");
  throw new Error(`GDM_STATE_STORE: unknown store ${kind}`);
}
