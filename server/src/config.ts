import { randomBytes } from "node:crypto";
import { appendFileSync, mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { Admission, fileSink } from "./admission.js";
import type { Runner } from "./engine.js";
import { fileURLToPath } from "node:url";
import { Engine } from "./engine.js";
import { loadDirectory, type Directory } from "./identity.js";
import { loadPolicy, type Policy, type Principal } from "./policy.js";
import { currentQuery, Service } from "./service.js";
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
  const fleetCap = policy.fleet?.database.max_concurrent_queries ?? 0;
  const backend =
    backendName === "postgres" ? new PostgresBackend(readGatewayUrl(join(paths.keys, "pg-gateway.json")), 5000, Math.max(8, fleetCap)) : undefined;
  const engine = await Engine.create({
    policy,
    dataDir: paths.data,
    layers: { analyzer: !off.has("analyzer"), roleDatabase: !off.has("role_database") },
    backend,
    wrapRunner: benchWrapper(policy),
  });
  const state = openStore();
  let admission: Admission | false = false;
  if (policy.fleet) {
    const serverId = process.env.GDM_SERVER_ID || `srv-${randomBytes(3).toString("hex")}`;
    const file = process.env.GDM_FLEET_EVENTS ?? join(ROOT, "var", "fleet", `events-${serverId}.jsonl`);
    admission = new Admission(state, policy.fleet.database, {
      serverId,
      runId: process.env.GDM_RUN_ID || undefined,
      events: file === "off" ? null : fileSink(file),
      queryTimeoutMs: engine.queryTimeoutMs,
    });
  }
  const bench = Boolean(Number(process.env.GDM_BENCH_DELAY_MS ?? 0) || process.env.GDM_BENCH_TRACE);
  return { service: new Service(engine, state, { admission, revealQueryId: bench }), directory: loadDirectory(paths.principals, policy) };
}

/**
 * Benchmark only (ADR 0014), off unless set, with a warning at startup:
 *   GDM_BENCH_DELAY_MS  adds a fixed wait before every database call (the real backend still runs);
 *   GDM_BENCH_TRACE     appends the start and end of every database call to a JSONL file, to count
 *                       how many ran at once independently of the admission events.
 *   GDM_BENCH_STARTS    with GDM_BENCH_TRACE: also appends a line when a database call starts, so a live
 *                       view can show the calls still running. Lines pair up by `k`.
 * Either one also adds the call's `request_id` to query results and trace lines, so a client's
 * calls can be matched to their database calls and admission events.
 */
function benchWrapper(policy: Policy): ((r: Runner, p: Principal) => Runner) | undefined {
  const delay = Number(process.env.GDM_BENCH_DELAY_MS ?? 0);
  const traceFile = process.env.GDM_BENCH_TRACE;
  if (!delay && !traceFile) return undefined;
  if (!Number.isFinite(delay) || delay < 0) throw new Error("GDM_BENCH_DELAY_MS must be a non-negative number");
  process.stderr.write(
    `governed-data-mcp: WARNING benchmark mode: ${delay ? `every database call waits ${delay} ms more` : ""}${delay && traceFile ? "; " : ""}${
      traceFile ? `database call timings go to ${traceFile}` : ""
    }; query results carry their request_id. Not for normal use.\n`,
  );
  const sink = traceFile ? openTrace(traceFile) : undefined;
  const starts = traceFile && process.env.GDM_BENCH_STARTS ? openTrace(process.env.GDM_BENCH_STARTS) : undefined;
  let calls = 0;
  const timed = async <T>(p: Principal, fn: () => Promise<T>): Promise<T> => {
    const s = Date.now();
    const team = p.agent !== undefined ? (policy.agents[p.agent]?.team ?? null) : null;
    const k = starts ? calls++ : undefined; // left out of the JSON when undefined
    starts?.(`${JSON.stringify({ k, s, team })}\n`);
    try {
      if (delay) await new Promise((r) => setTimeout(r, delay));
      return await fn();
    } finally {
      sink?.(`${JSON.stringify({ k, s, e: Date.now(), team, request_id: currentQuery.getStore()?.id ?? null })}\n`);
    }
  };
  return (r, p) => ({
    rows: (sql, params, max) => timed(p, () => r.rows(sql, params, max)),
    values: (sql) => timed(p, () => r.values(sql)),
  });
}

function openTrace(file: string): (line: string) => void {
  mkdirSync(dirname(file), { recursive: true });
  return (line) => appendFileSync(file, line);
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
