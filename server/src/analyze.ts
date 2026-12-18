/**
 * Static analysis of one SQL query, using DuckDB's own parser (json_serialize_sql),
 * so the analyzer reads exactly the dialect that later executes.
 *
 * Output: every place a base-table column is used, with the clause it appears in
 * (select / where / join / group / having / qualify / order / limit) and the chain of
 * functions/operators wrapped around it (outermost first). Columns are traced through
 * aliases, CTEs, derived tables, set operations and expression subqueries.
 *
 * The analyzer knows the catalog but not the policy; decisions are made in decide.ts.
 * Anything it does not understand becomes an issue, and issues deny the query.
 */

// The AST is DuckDB's JSON serialization; it is walked structurally.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Node = any;

export type Clause = "select" | "where" | "join" | "group" | "having" | "qualify" | "order" | "limit";

export interface Origin {
  table: string;
  column: string;
  /** Name the base relation has in its FROM clause (alias or table name). */
  relAlias: string;
  /** Distinct per base-table occurrence in the query. */
  relId: number;
  /** Functions / operators around the column, outermost first. Empty = the raw value. */
  path: string[];
}

export interface ColumnUse extends Origin {
  clause: Clause;
}

export type IssueCode =
  | "PARSE_ERROR"
  | "NOT_A_SELECT"
  | "MULTIPLE_STATEMENTS"
  | "UNKNOWN_TABLE"
  | "UNKNOWN_COLUMN"
  | "SCHEMA_NOT_ALLOWED"
  | "TABLE_FUNCTION_NOT_ALLOWED"
  | "FUNCTION_NOT_ALLOWED"
  | "UNSUPPORTED_SQL";

export interface Issue {
  code: IssueCode;
  detail: string;
}

export interface Shape {
  topNodeType: string;
  ctes: number;
  subqueries: number;
  setOps: number;
  windows: number;
  aggregateFilters: number;
}

export interface Analysis {
  /** The JSON AST of the single statement (undefined when parsing failed). */
  statement?: Node;
  tables: string[];
  baseRelations: { relId: number; table: string; alias: string }[];
  uses: ColumnUse[];
  issues: Issue[];
  shape: Shape;
}

interface Output {
  name: string;
  origins: Origin[];
}

interface Rel {
  name: string;
  order: string[];
  columns: Map<string, Origin[]>;
  baseTable?: string;
}

interface Scope {
  rels: Rel[];
  selectAliases?: Map<string, Origin[]>;
  parent?: Scope;
}

type Ctes = Map<string, Output[]>;

export const AGGREGATE_FUNCTIONS = new Set([
  "avg", "mean", "sum", "count", "count_star", "min", "max", "median", "mode", "quantile",
  "quantile_cont", "quantile_disc", "stddev", "stddev_pop", "stddev_samp", "variance",
  "var_pop", "var_samp", "string_agg", "group_concat", "list", "array_agg", "first", "last",
  "any_value", "arg_max", "arg_min", "max_by", "min_by", "bit_and", "bit_or", "bool_and",
  "bool_or", "approx_count_distinct", "approx_quantile", "histogram", "product", "fsum",
  "kurtosis", "skewness", "entropy", "corr", "covar_pop", "covar_samp",
]);

/** Scalar functions that expose the server's environment or configuration. */
export const DENIED_FUNCTIONS = new Set(["getenv", "current_setting", "which_secret", "current_schemas", "pg_get_viewdef"]);

const ALLOWED_SCHEMAS = new Set(["", "main"]);
const ALLOWED_CATALOGS = new Set(["", "memory"]);

export interface AnalyzerOptions {
  /** table -> columns, lowercase, in table order. */
  catalog: Map<string, string[]>;
  /** Whether `*` should expand to this column (hidden columns are skipped, not denied). */
  starVisible: (table: string, column: string) => boolean;
}

export function analyzeParsed(parsed: Node, opts: AnalyzerOptions): Analysis {
  return new Analyzer(opts).run(parsed);
}

class Analyzer {
  private uses: ColumnUse[] = [];
  private issues: Issue[] = [];
  private tables = new Set<string>();
  private baseRelations: { relId: number; table: string; alias: string }[] = [];
  private relCounter = 0;
  private shape: Shape = { topNodeType: "", ctes: 0, subqueries: 0, setOps: 0, windows: 0, aggregateFilters: 0 };

  constructor(private opts: AnalyzerOptions) {}

  run(parsed: Node): Analysis {
    let statement: Node;
    if (!parsed || parsed.error) {
      const msg = String(parsed?.error_message ?? "parse failed");
      this.issue(/only select/i.test(msg) ? "NOT_A_SELECT" : "PARSE_ERROR", msg);
    } else if (!Array.isArray(parsed.statements) || parsed.statements.length !== 1) {
      this.issue(
        parsed.statements?.length ? "MULTIPLE_STATEMENTS" : "PARSE_ERROR",
        `expected exactly one statement, got ${parsed.statements?.length ?? 0}`,
      );
    } else {
      statement = parsed.statements[0];
      if (statement.named_param_map && statement.named_param_map.length) {
        this.issue("UNSUPPORTED_SQL", "named parameters");
      }
      this.shape.topNodeType = String(statement.node?.type ?? "");
      this.node(statement.node, new Map(), undefined, "select");
    }
    return {
      statement,
      tables: [...this.tables].sort(),
      baseRelations: this.baseRelations,
      uses: this.uses,
      issues: this.issues,
      shape: this.shape,
    };
  }

  private issue(code: IssueCode, detail: string) {
    if (!this.issues.some((i) => i.code === code && i.detail === detail)) {
      this.issues.push({ code, detail });
    }
  }

  private record(origins: Origin[], clause: Clause) {
    for (const o of origins) this.uses.push({ ...o, clause });
  }

  // ---- query nodes -------------------------------------------------------

  private node(node: Node, ctes: Ctes, outer: Scope | undefined, outputClause: Clause | null): Output[] {
    if (!node || typeof node !== "object") {
      this.issue("UNSUPPORTED_SQL", "missing query node");
      return [];
    }
    const localCtes = this.ctes(node, ctes, outer);
    switch (node.type) {
      case "SELECT_NODE":
        return this.selectNode(node, localCtes, outer, outputClause);
      case "SET_OPERATION_NODE":
        return this.setOpNode(node, localCtes, outer, outputClause);
      default:
        this.issue("UNSUPPORTED_SQL", `query node ${node.type}`);
        return [];
    }
  }

  private ctes(node: Node, ctes: Ctes, outer: Scope | undefined): Ctes {
    const entries = node.cte_map?.map ?? [];
    if (!entries.length) return ctes;
    const local: Ctes = new Map(ctes);
    for (const entry of entries) {
      this.shape.ctes++;
      const name = String(entry.key).toLowerCase();
      let outputs = this.node(entry.value?.query_node, local, outer, null);
      const aliases: string[] = entry.value?.aliases ?? [];
      outputs = rename(outputs, aliases);
      local.set(name, outputs);
    }
    return local;
  }

  private selectNode(node: Node, ctes: Ctes, outer: Scope | undefined, outputClause: Clause | null): Output[] {
    const scope: Scope = { rels: [], parent: outer };
    this.from(node.from_table, scope, ctes);

    const outputs: Output[] = [];
    for (const item of node.select_list ?? []) {
      if (item.class === "STAR") {
        outputs.push(...this.expandStar(item, scope));
        continue;
      }
      const origins = this.expr(item, scope, [], ctes);
      const name = item.alias || (item.class === "COLUMN_REF" ? lastName(item.column_names) : "");
      outputs.push({ name: String(name).toLowerCase(), origins });
    }
    // DuckDB lets WHERE / GROUP BY / HAVING / ORDER BY refer to select-list aliases.
    scope.selectAliases = new Map(outputs.filter((o) => o.name).map((o) => [o.name, o.origins]));

    if (outputClause) for (const o of outputs) this.record(o.origins, outputClause);

    if (node.where_clause) this.record(this.expr(node.where_clause, scope, [], ctes), "where");

    for (const g of node.group_expressions ?? []) {
      this.record(this.positional(g, scope, outputs, ctes), "group");
    }
    if (node.aggregate_handling === "FORCE_AGGREGATES") {
      // GROUP BY ALL: every non-aggregated select item is a grouping key.
      for (const o of outputs) {
        this.record(o.origins.filter((x) => !x.path.some((p) => AGGREGATE_FUNCTIONS.has(p))), "group");
      }
    } else if (node.aggregate_handling && node.aggregate_handling !== "STANDARD_HANDLING") {
      this.issue("UNSUPPORTED_SQL", `aggregate handling ${node.aggregate_handling}`);
    }
    if (node.having) this.record(this.expr(node.having, scope, [], ctes), "having");
    if (node.qualify) this.record(this.expr(node.qualify, scope, [], ctes), "qualify");

    this.modifiers(node.modifiers ?? [], scope, outputs, ctes);
    return outputs;
  }

  private setOpNode(node: Node, ctes: Ctes, outer: Scope | undefined, outputClause: Clause | null): Output[] {
    this.shape.setOps++;
    const children: Node[] = node.children ?? [node.left, node.right].filter(Boolean);
    let merged: Output[] = [];
    children.forEach((child, i) => {
      const outs = this.node(child, ctes, outer, outputClause);
      if (i === 0) merged = outs.map((o) => ({ name: o.name, origins: [...o.origins] }));
      else outs.forEach((o, j) => merged[j]?.origins.push(...o.origins));
    });
    const scope: Scope = {
      rels: [relFromOutputs("", merged)],
      parent: outer,
      selectAliases: new Map(merged.map((o) => [o.name, o.origins])),
    };
    // INTERSECT, EXCEPT and UNION without ALL compare whole rows across branches: an equality
    // test against whatever the other branch holds, e.g. a guessed email. Treat as a filter.
    if (!(node.setop_type === "UNION" || node.setop_type === "UNION_BY_NAME") || !node.setop_all) {
      for (const out of merged) this.record(out.origins, "where");
    }
    this.modifiers(node.modifiers ?? [], scope, merged, ctes);
    return merged;
  }

  private modifiers(mods: Node[], scope: Scope, outputs: Output[], ctes: Ctes) {
    for (const m of mods) {
      switch (m.type) {
        case "ORDER_MODIFIER":
          for (const o of m.orders ?? []) {
            if (o.expression?.class === "STAR") {
              for (const out of outputs) this.record(out.origins, "order"); // ORDER BY ALL
            } else {
              this.record(this.positional(o.expression, scope, outputs, ctes), "order");
            }
          }
          break;
        case "LIMIT_MODIFIER":
        case "LIMIT_PERCENT_MODIFIER":
          for (const k of ["limit", "offset"]) {
            if (m[k]) this.record(this.expr(m[k], scope, [], ctes), "limit");
          }
          break;
        case "DISTINCT_MODIFIER":
          for (const t of m.distinct_on_targets ?? []) {
            this.record(this.positional(t, scope, outputs, ctes), "group");
          }
          break;
        default:
          this.issue("UNSUPPORTED_SQL", `modifier ${m.type}`);
      }
    }
  }

  /** GROUP BY / ORDER BY items: an integer constant refers to a select-list position. */
  private positional(e: Node, scope: Scope, outputs: Output[], ctes: Ctes): Origin[] {
    if (e?.class === "CONSTANT" && e.literal?.kind && /INT/.test(e.literal.kind)) {
      const idx = Number(e.literal.text) - 1;
      const out = outputs[idx];
      if (!out) {
        this.issue("UNSUPPORTED_SQL", `position ${idx + 1} out of range`);
        return [];
      }
      return out.origins;
    }
    return this.expr(e, scope, [], ctes);
  }

  // ---- FROM ---------------------------------------------------------------

  private from(t: Node, scope: Scope, ctes: Ctes) {
    if (!t) return;
    switch (t.type) {
      case "EMPTY":
        return;
      case "BASE_TABLE":
        return this.baseTable(t, scope, ctes);
      case "SUBQUERY": {
        this.shape.subqueries++;
        // Pass the current scope as outer: DuckDB allows implicit LATERAL references.
        const outs = rename(this.node(t.subquery?.node, ctes, scope, null), t.column_name_alias ?? []);
        scope.rels.push(relFromOutputs(String(t.alias ?? "").toLowerCase(), outs));
        return;
      }
      case "JOIN": {
        this.from(t.left, scope, ctes);
        const leftRels = [...scope.rels];
        this.from(t.right, scope, ctes);
        const rightRels = scope.rels.slice(leftRels.length);
        const ref = String(t.ref_type ?? "REGULAR");
        if (!["REGULAR", "NATURAL", "CROSS"].includes(ref)) {
          this.issue("UNSUPPORTED_SQL", `${ref} join`);
        }
        if (t.condition) this.record(this.expr(t.condition, scope, [], ctes), "join");
        const usingCols: string[] = (t.using_columns ?? []).map((c: string) => c.toLowerCase());
        if (ref === "NATURAL") {
          const left = new Set(leftRels.flatMap((r) => [...r.columns.keys()]));
          for (const r of rightRels) for (const c of r.columns.keys()) if (left.has(c)) usingCols.push(c);
        }
        for (const c of usingCols) {
          for (const r of [...leftRels, ...rightRels]) {
            const o = r.columns.get(c);
            if (o) this.record(o, "join");
          }
        }
        return;
      }
      case "TABLE_FUNCTION":
        this.issue("TABLE_FUNCTION_NOT_ALLOWED", String(t.function?.function_name ?? "table function"));
        scope.rels.push({ name: String(t.alias ?? "").toLowerCase(), order: [], columns: new Map() });
        return;
      case "EXPRESSION_LIST": {
        const names: string[] = (t.expected_names ?? t.column_name_alias ?? []).map((n: string) =>
          String(n).toLowerCase(),
        );
        for (const row of t.values ?? []) for (const v of row) this.expr(v, scope, [], ctes);
        scope.rels.push({
          name: String(t.alias ?? "").toLowerCase(),
          order: names,
          columns: new Map(names.map((n) => [n, []])),
        });
        return;
      }
      default:
        this.issue("UNSUPPORTED_SQL", `FROM item ${t.type}`);
    }
  }

  private baseTable(t: Node, scope: Scope, ctes: Ctes) {
    const table = String(t.table_name).toLowerCase();
    const schema = String(t.schema_name ?? "").toLowerCase();
    const catalog = String(t.catalog_name ?? "").toLowerCase();
    const alias = String(t.alias || t.table_name).toLowerCase();
    if (t.at_clause) this.issue("UNSUPPORTED_SQL", "AT clause");

    if (!schema && !catalog && ctes.has(table)) {
      const outs = rename(ctes.get(table)!, t.column_name_alias ?? []);
      scope.rels.push(relFromOutputs(alias, outs));
      return;
    }
    if (!ALLOWED_SCHEMAS.has(schema) || !ALLOWED_CATALOGS.has(catalog)) {
      this.issue("SCHEMA_NOT_ALLOWED", [catalog, schema, table].filter(Boolean).join("."));
    }
    const cols = this.opts.catalog.get(table);
    if (!cols) {
      this.issue("UNKNOWN_TABLE", table);
      scope.rels.push({ name: alias, order: [], columns: new Map() });
      return;
    }
    this.tables.add(table);
    const relId = ++this.relCounter;
    this.baseRelations.push({ relId, table, alias });
    const renames: string[] = (t.column_name_alias ?? []).map((c: string) => c.toLowerCase());
    const columns = new Map<string, Origin[]>();
    const order: string[] = [];
    cols.forEach((col, i) => {
      const visibleName = renames[i] ?? col;
      order.push(visibleName);
      columns.set(visibleName, [{ table, column: col, relAlias: alias, relId, path: [] }]);
    });
    scope.rels.push({ name: alias, order, columns, baseTable: table });
  }

  private expandStar(item: Node, scope: Scope): Output[] {
    if (
      item.columns ||
      item.expr ||
      (item.replace_list && Object.keys(item.replace_list).length) ||
      (item.rename_list && Object.keys(item.rename_list).length) ||
      (item.qualified_exclude_list && item.qualified_exclude_list.length)
    ) {
      this.issue("UNSUPPORTED_SQL", "star with COLUMNS/REPLACE/RENAME");
      return [];
    }
    const exclude = new Set<string>(
      (item.exclude_list ?? []).map((x: unknown) => String(Array.isArray(x) ? x[x.length - 1] : x).toLowerCase()),
    );
    const relName = String(item.relation_name ?? "").toLowerCase();
    const rels = relName ? scope.rels.filter((r) => r.name === relName) : scope.rels;
    if (relName && !rels.length) this.issue("UNKNOWN_TABLE", relName);
    const outs: Output[] = [];
    for (const r of rels) {
      for (const name of r.order) {
        if (exclude.has(name)) continue;
        const origins = r.columns.get(name) ?? [];
        if (r.baseTable && origins[0] && !this.opts.starVisible(r.baseTable, origins[0].column)) continue;
        outs.push({ name, origins });
      }
    }
    return outs;
  }

  // ---- expressions --------------------------------------------------------

  private expr(e: Node, scope: Scope, path: string[], ctes: Ctes): Origin[] {
    if (!e || typeof e !== "object") return [];
    switch (e.class) {
      case "COLUMN_REF": {
        const found = this.resolve(e.column_names ?? [], scope);
        // DuckDB's parser leaves a bare `current_date` (and its kin) as a column reference and binds
        // it as the date or time only when no column of that name is in scope. Same order here: a
        // column wins; otherwise it is a constant that reads no data.
        if (!found && isDateTimeKeyword(e.column_names)) return [];
        if (!found) {
          this.issue("UNKNOWN_COLUMN", (e.column_names ?? []).join("."));
          return [];
        }
        return found.map((o) => ({ ...o, path: [...path, ...o.path] }));
      }
      case "CONSTANT":
      case "DEFAULT":
        return [];
      case "PARAMETER":
        this.issue("UNSUPPORTED_SQL", "parameter");
        return [];
      case "LAMBDA":
      case "LAMBDA_REF":
        this.issue("UNSUPPORTED_SQL", "lambda");
        return [];
      case "STAR":
        this.issue("UNSUPPORTED_SQL", "star inside an expression");
        return [];
      case "SUBQUERY": {
        this.shape.subqueries++;
        const outs = this.node(e.subquery?.node, ctes, scope, null);
        const kind = String(e.subquery_type ?? "SCALAR");
        const tag = kind === "SCALAR" ? [] : kind.includes("EXISTS") ? ["exists"] : ["in"];
        const res = outs.flatMap((o) => o.origins.map((x) => ({ ...x, path: [...path, ...tag, ...x.path] })));
        if (e.child) res.push(...this.expr(e.child, scope, [...path, "in"], ctes));
        return res;
      }
      case "FUNCTION": {
        if (e.filter) this.shape.aggregateFilters++;
        const name = String(e.function_name ?? "function").toLowerCase();
        if (DENIED_FUNCTIONS.has(name)) this.issue("FUNCTION_NOT_ALLOWED", name);
        return this.children(e, scope, [...path, name], ctes);
      }
      case "WINDOW": {
        this.shape.windows++;
        const name = `window:${String(e.function_name ?? "").toLowerCase()}`;
        return this.children(e, scope, [...path, name], ctes);
      }
      default: {
        const name = String(e.type ?? e.class ?? "expr").toLowerCase();
        return this.children(e, scope, [...path, name], ctes);
      }
    }
  }

  private children(e: Node, scope: Scope, path: string[], ctes: Ctes): Origin[] {
    const out: Origin[] = [];
    const visit = (v: Node, top: boolean) => {
      if (!v || typeof v !== "object") return;
      if (Array.isArray(v)) {
        for (const x of v) visit(x, false);
        return;
      }
      if (!top && typeof v.class === "string") {
        out.push(...this.expr(v, scope, path, ctes));
        return;
      }
      for (const [k, x] of Object.entries(v)) {
        if (k === "literal" || k === "qualified_name") continue;
        visit(x, false);
      }
    };
    visit(e, true);
    return out;
  }

  private resolve(names: string[], scope: Scope): Origin[] | null {
    const parts = names.map((n) => String(n).toLowerCase());
    const col = parts[parts.length - 1]!;
    for (let s: Scope | undefined = scope; s; s = s.parent) {
      if (parts.length === 1) {
        const hits = s.rels.filter((r) => r.columns.has(col));
        if (hits.length) return hits.flatMap((r) => r.columns.get(col)!);
        const alias = s.selectAliases?.get(col);
        if (alias) return alias;
      } else {
        const relName = parts[parts.length - 2]!;
        const hits = s.rels.filter((r) => r.name === relName && r.columns.has(col));
        if (hits.length) return hits.flatMap((r) => r.columns.get(col)!);
        // a.b where a is a column: struct field access.
        if (parts.length === 2) {
          const structHits = s.rels.filter((r) => r.columns.has(parts[0]!));
          if (structHits.length) {
            return structHits.flatMap((r) =>
              r.columns.get(parts[0]!)!.map((o) => ({ ...o, path: [...o.path, "struct_extract"] })),
            );
          }
        }
      }
    }
    return null;
  }
}

/** Bare keywords DuckDB evaluates to the current date or time. Never names that describe the session or user. */
const DATE_TIME_KEYWORDS = new Set(["current_date", "current_time", "current_timestamp", "localtime", "localtimestamp"]);

function isDateTimeKeyword(names: string[] | undefined): boolean {
  return !!names && names.length === 1 && DATE_TIME_KEYWORDS.has(String(names[0]).toLowerCase());
}

function lastName(names: string[] | undefined): string {
  return names && names.length ? String(names[names.length - 1]) : "";
}

function rename(outputs: Output[], aliases: string[]): Output[] {
  if (!aliases.length) return outputs;
  return outputs.map((o, i) => ({ name: aliases[i] ? aliases[i]!.toLowerCase() : o.name, origins: o.origins }));
}

function relFromOutputs(name: string, outputs: Output[]): Rel {
  const columns = new Map<string, Origin[]>();
  const order: string[] = [];
  for (const o of outputs) {
    if (!o.name) continue;
    order.push(o.name);
    columns.set(o.name, [...(columns.get(o.name) ?? []), ...o.origins]);
  }
  return { name, order, columns };
}
