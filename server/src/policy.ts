import { readFileSync } from "node:fs";
import { parse as parseYaml } from "yaml";
import { z } from "zod";

export const COLUMN_MODES = ["allow", "mask", "aggregate_only", "deny"] as const;
export type ColumnMode = (typeof COLUMN_MODES)[number];

const RowFilterSchema = z
  .object({
    column: z.string(),
    equals_attribute: z.string(),
  })
  .strict();

const TablePolicySchema = z
  .object({
    columns: z.record(z.string(), z.enum(COLUMN_MODES)),
    row_filter: RowFilterSchema.optional(),
  })
  .strict();

const QuotaSchema = z
  .object({
    queries_per_day: z.number().int().min(0).optional(),
    rows_per_day: z.number().int().min(0).optional(),
  })
  .strict();

const RolePolicySchema = z
  .object({
    description: z.string().optional(),
    tables: z.record(z.string(), TablePolicySchema).default({}),
    quotas: QuotaSchema.default({}),
    /** Actions this role may request. */
    actions: z.array(z.string()).default([]),
  })
  .strict();

const ParamTypeSchema = z.enum(["integer", "number", "string"]);

const ActionSchema = z
  .object({
    description: z.string(),
    params: z.record(z.string(), ParamTypeSchema),
    approval: z
      .object({
        approver_roles: z.array(z.string()).min(1),
        /** Requests whose `amount` is below this are approved automatically ... */
        auto_approve_below: z.number().min(0).default(0),
        /** ... until the requester's automatically approved total for the day reaches this. */
        daily_auto_approved_total: z.number().min(0).default(0),
        expires_after_hours: z.number().min(0).default(24),
      })
      .strict(),
    limits: z.object({ per_day_count: z.number().int().min(0).optional() }).strict().default({}),
  })
  .strict();

export const PolicySchema = z
  .object({
    version: z.literal(1),
    defaults: z
      .object({
        min_group_size: z.number().int().min(1),
        max_rows: z.number().int().min(1),
        queries_per_day: z.number().int().min(0),
        rows_per_day: z.number().int().min(0),
      })
      .strict(),
    entities: z.record(z.string(), z.string()).default({}),
    roles: z.record(z.string(), RolePolicySchema),
    actions: z.record(z.string(), ActionSchema).default({}),
  })
  .strict();

export type Policy = z.infer<typeof PolicySchema>;
export type RolePolicy = z.infer<typeof RolePolicySchema>;
export type TablePolicy = z.infer<typeof TablePolicySchema>;
export type RowFilter = z.infer<typeof RowFilterSchema>;
export type ActionPolicy = z.infer<typeof ActionSchema>;
export type ParamType = z.infer<typeof ParamTypeSchema>;

/** Who is calling. Comes from the identity source, never from tool arguments. */
export interface Principal {
  subject: string;
  role: string;
  attributes: Record<string, string>;
}

export function loadPolicy(path: string): Policy {
  const raw = parseYaml(readFileSync(path, "utf8"));
  return PolicySchema.parse(raw);
}

/** Mode of one column for a role. Unknown tables and unlisted columns are denied. */
export function columnMode(role: RolePolicy, table: string, column: string): ColumnMode {
  const t = role.tables[table];
  if (!t) return "deny";
  return t.columns[column] ?? t.columns["*"] ?? "deny";
}

export function tableAllowed(role: RolePolicy, table: string): boolean {
  return Object.hasOwn(role.tables, table);
}

/** Validates the policy against the real catalog so a typo cannot silently widen access. */
export function checkPolicyAgainstCatalog(
  policy: Policy,
  catalog: Map<string, string[]>,
): string[] {
  const problems: string[] = [];
  for (const [roleName, role] of Object.entries(policy.roles)) {
    for (const [table, tp] of Object.entries(role.tables)) {
      const cols = catalog.get(table);
      if (!cols) {
        problems.push(`role ${roleName}: unknown table ${table}`);
        continue;
      }
      for (const col of Object.keys(tp.columns)) {
        if (col !== "*" && !cols.includes(col)) {
          problems.push(`role ${roleName}: unknown column ${table}.${col}`);
        }
      }
      if (tp.row_filter && !cols.includes(tp.row_filter.column)) {
        problems.push(`role ${roleName}: row_filter column ${table}.${tp.row_filter.column} not found`);
      }
    }
  }
  for (const [roleName, role] of Object.entries(policy.roles)) {
    for (const a of role.actions) if (!policy.actions[a]) problems.push(`role ${roleName}: unknown action ${a}`);
  }
  for (const [name, a] of Object.entries(policy.actions)) {
    for (const r of a.approval.approver_roles) {
      if (!policy.roles[r]) problems.push(`action ${name}: unknown approver role ${r}`);
    }
  }
  for (const [table, key] of Object.entries(policy.entities)) {
    const cols = catalog.get(table);
    if (!cols || !cols.includes(key)) problems.push(`entities: ${table}.${key} not found`);
  }
  return problems;
}
