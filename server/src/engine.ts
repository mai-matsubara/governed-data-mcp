/**
 * The query engine: parse -> analyze -> decide (layer 1) -> group-size check ->
 * execute against the principal's own database (layer 2).
 *
 * Layer 2 is a separate in-memory DuckDB per principal that only ever receives the
 * rows and columns the policy grants: denied columns are not copied, masked columns
 * are copied as the constant '***', row filters are applied while copying. External
 * file access is then switched off and the configuration locked. A query that slips
 * past layer 1 still cannot read what was never copied in.
 */
import { join } from "node:path";
import { DuckDBInstance, type DuckDBConnection } from "@duckdb/node-api";
import { analyzeParsed, AGGREGATE_FUNCTIONS, type Analysis } from "./analyze.js";
import { BusyError } from "./admission.js";
import { decideStatic, type Reason } from "./decide.js";
import { checkPolicyAgainstCatalog, columnMode, effectiveRole, type Policy, type Principal, type RolePolicy } from "./policy.js";

export const MASK_VALUE = "***";

export const TABLES = ["employees", "customers", "orders", "refunds", "support_tickets"] as const;

export interface Layers {
  /** Layer 1: static analysis + decision before execution. */
  analyzer: boolean;
  /** Layer 2: per-principal database holding only granted data. Off = raw tables. */
  roleDatabase: boolean;
}

export interface EngineOptions {
  policy: Policy;
  dataDir: string;
  layers?: Partial<Layers>;
  timeoutMs?: number;
  /** Wraps every runner, e.g. to add a fixed delay or record timings in a benchmark. */
  wrapRunner?: (runner: Runner, principal: Principal) => Runner;
  /**
   * Where layer 2 runs. Default: a per-principal in-memory DuckDB. Optionally a Postgres database
   * whose own grants and row-level security enforce the same scope (see pg.ts).
   */
  backend?: Backend;
}

/** Executes SQL in the principal's scope (layer 2). */
export interface Runner {
  rows(sql: string, params?: (string | number)[], max?: number): Promise<{ columns: string[]; rows: Record<string, unknown>[] }>;
  values(sql: string): Promise<unknown[][]>;
}

export interface Backend {
  name: string;
  /** Scope key: the same principal role/agent/filter attributes share one scope. */
  runner(principal: Principal, role: RolePolicy, scopeKey: string): Promise<Runner>;
}

export type Decision = "allow" | "deny" | "error" | "busy";

export interface QueryOptions {
  /**
   * Runs the database work (group-size check and the query) while holding a fleet slot (ADR
   * 0014). Throws BusyError when no slot came in time; then nothing touched the database.
   */
  admit?: <T>(work: () => Promise<T>, outcome: (r: T) => "ok" | "error") => Promise<T>;
}

export interface QueryResult {
  decision: Decision;
  reasons: Reason[];
  columns?: string[];
  rows?: Record<string, unknown>[];
  rowCount?: number;
  truncated?: boolean;
  /** With decision busy: when to try again. */
  retryAfterMs?: number;
  /** Present when the query was analyzed (useful for audit and tests). */
  analysis?: Pick<Analysis, "tables" | "uses" | "shape">;
}

export interface TableDescription {
  table: string;
  rowFilter?: string;
  columns: { name: string; type: string; mode: "allow" | "mask" | "aggregate_only" }[];
}

const DEFAULT_LAYERS: Layers = { analyzer: true, roleDatabase: true };

export class Engine {
  private readonly layers: Layers;
  private catalog = new Map<string, string[]>();
  private types = new Map<string, Map<string, string>>();
  private parser!: DuckDBConnection;
  private dbs = new Map<string, Promise<DuckDBConnection>>();

  private constructor(private readonly opts: EngineOptions) {
    this.layers = { ...DEFAULT_LAYERS, ...opts.layers };
  }

  static async create(opts: EngineOptions): Promise<Engine> {
    const e = new Engine(opts);
    await e.init();
    return e;
  }

  get policy(): Policy {
    return this.opts.policy;
  }

  get tableCatalog(): Map<string, string[]> {
    return this.catalog;
  }

  private parquet(table: string): string {
    return join(this.opts.dataDir, `${table}.parquet`);
  }

  private async init() {
    const inst = await DuckDBInstance.create(":memory:");
    const con = await inst.connect();
    for (const t of TABLES) {
      const r = await con.runAndReadAll(`DESCRIBE SELECT * FROM read_parquet(${lit(this.parquet(t))})`);
      const rows = r.getRowObjectsJson();
      this.catalog.set(t, rows.map((x) => String(x.column_name).toLowerCase()));
      this.types.set(t, new Map(rows.map((x) => [String(x.column_name).toLowerCase(), String(x.column_type)])));
    }
    con.closeSync();
    const problems = checkPolicyAgainstCatalog(this.opts.policy, this.catalog);
    if (problems.length) throw new Error(`policy does not match the data:\n${problems.join("\n")}`);
    // The parser connection holds no data and cannot read files.
    const pinst = await DuckDBInstance.create(":memory:");
    this.parser = await pinst.connect();
    await lockDown(this.parser);
  }

  /**
   * What the principal may do: the person's role, narrowed to the agent's limits when an agent
   * acts for them. Undefined (nothing allowed) for an unknown role, an unknown agent, or an agent
   * the person's role may not use.
   */
  role(principal: Principal): RolePolicy | undefined {
    const role = this.personRole(principal);
    if (!role || principal.agent === undefined) return role;
    const agent = this.opts.policy.agents[principal.agent];
    if (!agent || !agent.used_by_roles.includes(principal.role)) return undefined;
    return effectiveRole(role, agent);
  }

  /** The person's own role, ignoring any agent. */
  personRole(principal: Principal): RolePolicy | undefined {
    return this.opts.policy.roles[principal.role];
  }

  describe(principal: Principal): TableDescription[] {
    const role = this.role(principal);
    if (!role) return [];
    return Object.entries(role.tables).map(([table, tp]) => ({
      table,
      rowFilter: tp.row_filter ? `${tp.row_filter.column} = your ${tp.row_filter.equals_attribute}` : undefined,
      columns: (this.catalog.get(table) ?? [])
        .map((c) => ({ name: c, type: this.types.get(table)?.get(c) ?? "", mode: columnMode(role, table, c) }))
        .filter((c): c is TableDescription["columns"][number] => c.mode !== "deny")
        .map((c) => (c.mode === "mask" ? { ...c, type: "VARCHAR" } : c)),
    }));
  }

  async analyze(sql: string, role: RolePolicy): Promise<Analysis> {
    const r = await this.parser.runAndReadAll("SELECT json_serialize_sql($1)", [sql]);
    const parsed = JSON.parse(String(r.getRows()[0]![0]));
    const analysis = analyzeParsed(parsed, {
      catalog: this.catalog,
      starVisible: (t, c) => columnMode(role, t, c) !== "deny",
    });
    // json_serialize_sql reports only "not a SELECT" when any statement is something else.
    let count = 1;
    try {
      count = (await this.parser.extractStatements(sql)).count;
    } catch {
      // a parse error is already reported by the analysis
    }
    if (count > 1 && !analysis.issues.some((i) => i.code === "MULTIPLE_STATEMENTS")) {
      analysis.issues.push({ code: "MULTIPLE_STATEMENTS", detail: `expected exactly one statement, got ${count}` });
    }
    return analysis;
  }

  /** The data backend's query timeout. */
  get queryTimeoutMs(): number {
    return this.opts.timeoutMs ?? 5000;
  }

  async query(principal: Principal, sql: string, o: QueryOptions = {}): Promise<QueryResult> {
    const role = this.role(principal);
    if (!role) {
      return { decision: "deny", reasons: [{ code: "TABLE_NOT_ALLOWED", message: `unknown role ${principal.role}` }] };
    }
    let analysis: Analysis | undefined;
    let aggregateRelations: { relId: number; alias: string; table: string }[] = [];

    if (this.layers.analyzer) {
      analysis = await this.analyze(sql, role);
      const d = decideStatic(analysis, role, this.opts.policy.entities);
      const summary = { tables: analysis.tables, uses: analysis.uses, shape: analysis.shape };
      if (!d.allowed) return { decision: "deny", reasons: this.attribute(principal, analysis, d.reasons), analysis: summary };
      aggregateRelations = d.aggregateRelations;
    }

    // Everything from here touches the database: with admission, it runs inside a fleet slot.
    const work = () => this.execute(principal, role, sql, analysis, aggregateRelations);
    if (!o.admit) return work();
    try {
      return await o.admit(work, (r) => (r.decision === "error" ? "error" : "ok"));
    } catch (e) {
      if (!(e instanceof BusyError)) throw e;
      return { decision: "busy", reasons: [{ code: e.code, message: e.message }], retryAfterMs: e.retryAfterMs };
    }
  }

  private async execute(
    principal: Principal,
    role: RolePolicy,
    sql: string,
    analysis: Analysis | undefined,
    aggregateRelations: { relId: number; alias: string; table: string }[],
  ): Promise<QueryResult> {
    const maxRows = this.opts.policy.defaults.max_rows;
    const con = await this.runner(principal, role);
    if (analysis && aggregateRelations.length) {
      const summary = { tables: analysis.tables, uses: analysis.uses, shape: analysis.shape };
      const small = await this.groupSizeCheck(con, analysis, aggregateRelations);
      if (small) return { decision: "deny", reasons: [small], analysis: summary };
    }

    try {
      const res = await con.rows(sql, [], maxRows + 1);
      const rows = res.rows;
      const truncated = rows.length > maxRows;
      return {
        decision: "allow",
        reasons: [],
        columns: res.columns,
        rows: truncated ? rows.slice(0, maxRows) : rows,
        rowCount: Math.min(rows.length, maxRows),
        truncated,
        analysis: analysis && { tables: analysis.tables, uses: analysis.uses, shape: analysis.shape },
      };
    } catch (err) {
      return { decision: "error", reasons: [{ code: "QUERY_FAILED", message: String((err as Error).message ?? err) }] };
    }
  }

  /** Marks the reasons the person's own role would not have produced: the agent's limits. */
  private attribute(principal: Principal, analysis: Analysis, reasons: Reason[]): Reason[] {
    if (principal.agent === undefined) return reasons;
    const own = this.personRole(principal);
    if (!own) return reasons;
    const mine = decideStatic(analysis, own, this.opts.policy.entities).reasons;
    const same = (a: Reason, b: Reason) => a.code === b.code && a.table === b.table && a.column === b.column && a.clause === b.clause;
    return reasons.map((r) => (mine.some((m) => same(m, r)) ? r : { ...r, deniedBy: "agent" as const }));
  }

  /**
   * Server-authored lookup (never client SQL) against the principal's own database,
   * so it sees exactly the rows and columns the principal is granted.
   */
  async lookup(principal: Principal, sql: string, params: (string | number)[]): Promise<Record<string, unknown>[]> {
    const role = this.role(principal);
    if (!role) return [];
    const con = await this.runner(principal, role);
    try {
      return (await con.rows(sql, params)).rows;
    } catch {
      return []; // e.g. the table does not exist for this role
    }
  }

  /**
   * For every group the query would produce, count distinct entities behind each
   * aggregate-only relation (before HAVING / LIMIT). Any group below the threshold denies.
   */
  private isColumn(analysis: Analysis, name: string): boolean {
    return analysis.baseRelations.some((r) => this.catalog.get(r.table)?.includes(name.toLowerCase()));
  }

  private async groupSizeCheck(
    con: Runner,
    analysis: Analysis,
    rels: { relId: number; alias: string; table: string }[],
  ): Promise<Reason | null> {
    const min = this.opts.policy.defaults.min_group_size;
    const stmt = structuredClone(analysis.statement);
    clampLocations(stmt);
    const node = stmt.node;
    if (node.aggregate_handling === "FORCE_AGGREGATES") {
      node.group_expressions = node.select_list.filter((e: unknown) => !containsAggregate(e));
      // group_sets index into group_expressions; without them DuckDB drops the grouping.
      node.group_sets = node.group_expressions.length ? [node.group_expressions.map((_: unknown, i: number) => i)] : [];
      node.aggregate_handling = "STANDARD_HANDLING";
    }
    // The select list is replaced below, so GROUP BY 1 or GROUP BY <alias> must first be
    // rewritten to the expression they point at.
    node.group_expressions = (node.group_expressions ?? []).map((g: Record<string, unknown>) =>
      resolveGroupRef(g, node.select_list, (n) => this.isColumn(analysis, n)),
    );
    node.select_list = rels.map((r) => {
      const key = this.opts.policy.entities[r.table];
      return key ? countDistinct(r.alias, key) : countStar();
    });
    node.modifiers = [];
    node.having = null;
    node.qualify = null;
    const parsed = { error: false, statements: [stmt] };
    const back = await this.parser.runAndReadAll("SELECT json_deserialize_sql($1)", [JSON.stringify(parsed)]);
    const checkSql = String(back.getRows()[0]![0]);
    let rows: unknown[][];
    try {
      rows = await con.values(checkSql);
    } catch (err) {
      return { code: "QUERY_FAILED", message: `group-size check failed: ${(err as Error).message}` };
    }
    let smallest = Infinity;
    for (const row of rows) for (const v of row) smallest = Math.min(smallest, Number(v));
    if (smallest < min) {
      return {
        code: "SMALL_GROUP",
        message: `a group in the result covers fewer than ${min} distinct ${rels.map((r) => r.table).join("/")} (smallest: ${smallest})`,
      };
    }
    return null;
  }

  private async runner(principal: Principal, role: RolePolicy): Promise<Runner> {
    const r = await this.baseRunner(principal, role);
    return this.opts.wrapRunner ? this.opts.wrapRunner(r, principal) : r;
  }

  private async baseRunner(principal: Principal, role: RolePolicy): Promise<Runner> {
    const key = JSON.stringify([principal.role, principal.agent ?? null, filterAttributes(role, principal)]);
    if (this.opts.backend) return this.opts.backend.runner(principal, role, key);
    const con = await this.database(principal, role);
    return {
      rows: async (sql, params = [], max) => {
        const r = await this.withTimeout(con, () => (max ? con.runAndReadUntil(sql, max) : con.runAndReadAll(sql, params)));
        return { columns: r.columnNames(), rows: r.getRowObjectsJson() };
      },
      values: async (sql) => (await this.withTimeout(con, () => con.runAndReadAll(sql))).getRows() as unknown[][],
    };
  }

  private async withTimeout<T>(con: DuckDBConnection, fn: () => Promise<T>): Promise<T> {
    const ms = this.opts.timeoutMs ?? 5000;
    const timer = setTimeout(() => con.interrupt(), ms);
    try {
      return await fn();
    } finally {
      clearTimeout(timer);
    }
  }

  private database(principal: Principal, role: RolePolicy): Promise<DuckDBConnection> {
    const key = this.layers.roleDatabase
      ? JSON.stringify([principal.role, principal.agent ?? null, filterAttributes(role, principal)])
      : "__raw__";
    let db = this.dbs.get(key);
    if (!db) {
      db = this.layers.roleDatabase ? this.buildRoleDatabase(principal, role) : this.buildRawDatabase();
      this.dbs.set(key, db);
    }
    return db;
  }

  private async buildRoleDatabase(principal: Principal, role: RolePolicy): Promise<DuckDBConnection> {
    const inst = await DuckDBInstance.create(":memory:");
    const con = await inst.connect();
    for (const [table, tp] of Object.entries(role.tables)) {
      const cols = this.catalog.get(table) ?? [];
      const select: string[] = [];
      for (const c of cols) {
        const mode = columnMode(role, table, c);
        if (mode === "deny") continue;
        select.push(mode === "mask" ? `${lit(MASK_VALUE)}::VARCHAR AS ${ident(c)}` : ident(c));
      }
      let where = "";
      if (tp.row_filter) {
        const v = principal.attributes[tp.row_filter.equals_attribute];
        where = v === undefined ? " WHERE false" : ` WHERE ${ident(tp.row_filter.column)} = ${lit(v)}`;
      }
      await con.run(
        `CREATE TABLE ${ident(table)} AS SELECT ${select.join(", ") || "NULL AS _empty"} FROM read_parquet(${lit(this.parquet(table))})${where}`,
      );
    }
    await lockDown(con);
    return con;
  }

  private async buildRawDatabase(): Promise<DuckDBConnection> {
    const inst = await DuckDBInstance.create(":memory:");
    const con = await inst.connect();
    for (const t of TABLES) {
      await con.run(`CREATE TABLE ${ident(t)} AS SELECT * FROM read_parquet(${lit(this.parquet(t))})`);
    }
    await lockDown(con);
    return con;
  }
}

async function lockDown(con: DuckDBConnection) {
  await con.run("SET enable_external_access = false");
  await con.run("SET lock_configuration = true");
}

export function filterAttributes(role: RolePolicy, p: Principal): Record<string, string | null> {
  const out: Record<string, string | null> = {};
  for (const tp of Object.values(role.tables)) {
    if (tp.row_filter) out[tp.row_filter.equals_attribute] = p.attributes[tp.row_filter.equals_attribute] ?? null;
  }
  return out;
}

function lit(s: string): string {
  return `'${s.replaceAll("'", "''")}'`;
}

function ident(s: string): string {
  return `"${s.replaceAll('"', '""')}"`;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function containsAggregate(e: any): boolean {
  if (!e || typeof e !== "object") return false;
  if (Array.isArray(e)) return e.some(containsAggregate);
  if (e.class === "FUNCTION" && AGGREGATE_FUNCTIONS.has(String(e.function_name).toLowerCase())) return true;
  return Object.values(e).some(containsAggregate);
}

function fn(name: string, args: unknown[], distinct: boolean) {
  return {
    class: "FUNCTION",
    type: "FUNCTION",
    alias: "",
    query_location: 0,
    query_location_length: 0,
    function_name: name,
    schema: "",
    filter: null,
    order_bys: { type: "ORDER_MODIFIER", orders: [] },
    distinct,
    is_operator: false,
    export_state: false,
    catalog: "",
    arguments: args.map((expression) => ({ name: "", expression })),
    qualified_name: { path: [name] },
    is_legacy_function_call: false,
  };
}

function countDistinct(alias: string, column: string) {
  return fn(
    "count",
    [{ class: "COLUMN_REF", type: "COLUMN_REF", alias: "", query_location: 0, query_location_length: 0, column_names: [alias, column] }],
    true,
  );
}

function countStar() {
  return fn("count_star", [], false);
}

function resolveGroupRef(
  g: Record<string, unknown>,
  selectList: Record<string, unknown>[],
  isColumn: (name: string) => boolean,
): Record<string, unknown> {
  const strip = (e: Record<string, unknown>) => ({ ...structuredClone(e), alias: "" });
  if (g.class === "CONSTANT") {
    const lit = g.literal as { kind?: string; text?: string } | undefined;
    const v = g.value as { type?: { id?: string }; value?: unknown } | undefined;
    const kind = String(lit?.kind ?? v?.type?.id ?? "");
    const i = Number(lit?.text ?? v?.value);
    if (/INT/.test(kind) && Number.isInteger(i) && i >= 1 && i <= selectList.length) return strip(selectList[i - 1]!);
  }
  if (g.class === "COLUMN_REF") {
    const names = g.column_names as string[];
    if (names.length === 1 && !isColumn(names[0]!)) {
      const hit = selectList.find((e) => e.alias === names[0]);
      if (hit) return strip(hit);
    }
  }
  return g;
}

/**
 * DuckDB marks generated nodes with query_location = 2^64-1. JSON.parse turns that into a double
 * that no longer fits uint64, and json_deserialize_sql then rejects the tree. Locations only
 * matter for error messages, so reset the out-of-range ones.
 */
function clampLocations(x: unknown): void {
  if (Array.isArray(x)) {
    for (const v of x) clampLocations(v);
  } else if (x && typeof x === "object") {
    const o = x as Record<string, unknown>;
    for (const [k, v] of Object.entries(o)) {
      if (k === "query_location" && typeof v === "number" && !Number.isSafeInteger(v)) o[k] = 0;
      else clampLocations(v);
    }
  }
}
