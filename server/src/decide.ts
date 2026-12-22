/**
 * Layer 1: policy decision from the static analysis (no data touched).
 */
import type { Analysis, Clause, ColumnUse, IssueCode } from "./analyze.js";
import { columnMode, tableAllowed, type RolePolicy } from "./policy.js";

export type ReasonCode =
  | IssueCode
  | "TABLE_NOT_ALLOWED"
  | "COLUMN_NOT_ALLOWED"
  | "MASKED_COLUMN_IN_FILTER"
  | "MASKED_COLUMN_IN_GROUP_OR_ORDER"
  | "MASKED_COLUMN_IN_EXPRESSION"
  | "AGGREGATE_ONLY_NOT_AGGREGATED"
  | "AGGREGATE_ONLY_COMPLEX_QUERY"
  | "SMALL_GROUP"
  | "QUERY_FAILED"
  // No database slot (ADR 0014): retryable, not a policy decision.
  | "FLEET_BUSY"
  | "TEAM_BUSY"
  | "LEASE_LOST";

export interface Reason {
  code: ReasonCode;
  message: string;
  table?: string;
  column?: string;
  clause?: Clause;
  /** "agent" when the person alone would have been allowed: the agent's limits refused it. */
  deniedBy?: "agent";
}

/** Aggregates that may wrap an aggregate_only column (others such as min/max expose one person). */
export const PERMITTED_AGGREGATES = new Set(["avg", "mean", "sum", "count"]);

const FILTER_CLAUSES = new Set<Clause>(["where", "join", "having", "qualify", "limit"]);

export interface StaticDecision {
  allowed: boolean;
  reasons: Reason[];
  /** Base relations whose aggregate_only columns are used: they need the group-size check. */
  aggregateRelations: { relId: number; alias: string; table: string }[];
}

/**
 * @param entityKeys table -> its key column (policy.entities). Grouping by a bare masked column is
 * allowed only when the same relation is also grouped by its key: the groups are then one entity
 * each, so the masked column adds nothing (GROUP BY customer_id, full_name).
 */
export function decideStatic(analysis: Analysis, role: RolePolicy, entityKeys: Record<string, string> = {}): StaticDecision {
  const reasons: Reason[] = [];
  const add = (r: Reason) => {
    if (!reasons.some((x) => x.code === r.code && x.table === r.table && x.column === r.column && x.clause === r.clause)) {
      reasons.push(r);
    }
  };

  for (const i of analysis.issues) add({ code: i.code, message: i.detail });

  for (const t of analysis.tables) {
    if (!tableAllowed(role, t)) add({ code: "TABLE_NOT_ALLOWED", message: `table ${t} is not available to this role`, table: t });
  }

  const aggRelIds = new Set<number>();
  let usesAggregateOnly = false;

  for (const u of analysis.uses) {
    if (!tableAllowed(role, u.table)) continue; // already reported at table level
    const mode = columnMode(role, u.table, u.column);
    const where = { table: u.table, column: u.column, clause: u.clause };
    if (mode === "deny") {
      add({ code: "COLUMN_NOT_ALLOWED", message: `column ${u.table}.${u.column} is not available to this role`, ...where });
    } else if (mode === "mask") {
      if (u.clause === "group" && u.path.length === 0 && groupedByKey(analysis, u, entityKeys)) continue;
      const r = maskedViolation(u);
      if (r) add({ ...r, ...where });
    } else if (mode === "aggregate_only") {
      usesAggregateOnly = true;
      aggRelIds.add(u.relId);
      const inner = u.path[u.path.length - 1];
      const okClause = u.clause === "select" || u.clause === "order" || u.clause === "having";
      if (!okClause || !inner || !PERMITTED_AGGREGATES.has(inner)) {
        add({
          code: "AGGREGATE_ONLY_NOT_AGGREGATED",
          message: `${u.table}.${u.column} may only be used inside ${[...PERMITTED_AGGREGATES].join("/")} in SELECT, HAVING or ORDER BY`,
          ...where,
        });
      }
    }
  }

  if (usesAggregateOnly) {
    const s = analysis.shape;
    if (s.topNodeType !== "SELECT_NODE" || s.ctes || s.subqueries || s.setOps || s.windows || s.aggregateFilters) {
      add({
        code: "AGGREGATE_ONLY_COMPLEX_QUERY",
        message:
          "queries over aggregate-only columns must be a single SELECT without CTEs, subqueries, set operations, window functions or aggregate FILTER",
      });
    }
  }

  const aggregateRelations = analysis.baseRelations.filter((r) => aggRelIds.has(r.relId));
  return { allowed: reasons.length === 0, reasons, aggregateRelations };
}

function maskedViolation(u: ColumnUse): Omit<Reason, "table" | "column" | "clause"> | null {
  const name = `${u.table}.${u.column}`;
  if (FILTER_CLAUSES.has(u.clause)) {
    return { code: "MASKED_COLUMN_IN_FILTER", message: `masked column ${name} cannot be used to filter or join` };
  }
  if (u.clause === "group" || u.clause === "order") {
    return { code: "MASKED_COLUMN_IN_GROUP_OR_ORDER", message: `masked column ${name} cannot be grouped or sorted on` };
  }
  if (u.path.length) {
    return {
      code: "MASKED_COLUMN_IN_EXPRESSION",
      message: `masked column ${name} can only be selected as-is (found inside ${u.path.join(" > ")})`,
    };
  }
  return null;
}

function groupedByKey(a: Analysis, u: ColumnUse, entityKeys: Record<string, string>): boolean {
  const key = entityKeys[u.table];
  return (
    !!key &&
    a.uses.some((k) => k.relId === u.relId && k.column === key && k.clause === "group" && k.path.length === 0)
  );
}
