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

const RolePolicySchema = z
  .object({
    description: z.string().optional(),
    tables: z.record(z.string(), TablePolicySchema),
  })
  .strict();

export const PolicySchema = z
  .object({
    version: z.literal(1),
    defaults: z
      .object({
        min_group_size: z.number().int().min(1),
        max_rows: z.number().int().min(1),
      })
      .strict(),
    entities: z.record(z.string(), z.string()).default({}),
    roles: z.record(z.string(), RolePolicySchema),
  })
  .strict();

export type Policy = z.infer<typeof PolicySchema>;
export type RolePolicy = z.infer<typeof RolePolicySchema>;
export type TablePolicy = z.infer<typeof TablePolicySchema>;
export type RowFilter = z.infer<typeof RowFilterSchema>;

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
  for (const [table, key] of Object.entries(policy.entities)) {
    const cols = catalog.get(table);
    if (!cols || !cols.includes(key)) problems.push(`entities: ${table}.${key} not found`);
  }
  return problems;
}
