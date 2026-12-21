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

/** MCP tools; an agent lists the ones it may call. */
export const TOOL_NAMES = [
  "list_datasets",
  "describe_table",
  "query",
  "request_action",
  "action_status",
  "execute_action",
] as const;
export type ToolName = (typeof TOOL_NAMES)[number];

const AgentTablePolicySchema = z.object({ columns: z.record(z.string(), z.enum(COLUMN_MODES)) }).strict();

/**
 * A registered agent: an upper bound on what any person can do *through* it. What the agent can
 * do on a person's behalf is the intersection of this and the person's role.
 */
const AgentPolicySchema = z
  .object({
    description: z.string().optional(),
    /** Roles whose people may use this agent. */
    used_by_roles: z.array(z.string()).min(1),
    tools: z.array(z.enum(TOOL_NAMES)).default([]),
    actions: z.array(z.string()).default([]),
    tables: z.record(z.string(), AgentTablePolicySchema).default({}),
    /** Per person and agent, on top of the role's quotas. */
    quotas: QuotaSchema.default({}),
    /** Team whose share of the database this agent's queries count against (ADR 0014). */
    team: z.string().optional(),
    /** Rank of this agent's queries when they wait for the database (ADR 0014). */
    priority: z.enum(["high", "low"]).default("low"),
  })
  .strict();

/**
 * How many queries may run on the database at once, across every server sharing the state, and
 * per team (ADR 0014). Absent: no admission.
 */
const FleetSchema = z
  .object({
    database: z
      .object({
        max_concurrent_queries: z.number().int().min(1),
        /** How long a call may wait for a slot before it is told to come back. */
        max_wait_ms: z.number().int().min(0).default(2000),
        /** Retry hint returned with busy; jittered ±50%. */
        retry_after_ms: z.number().int().min(0).default(1000),
        /** A slot not renewed for this long is reclaimed. Must exceed the query timeout. */
        lease_ms: z.number().int().min(1).default(15000),
        /** A low-priority call that has waited this long ranks as high. */
        low_priority_aging_ms: z.number().int().min(0).default(1000),
        teams: z.record(z.string(), z.object({ max_concurrent_queries: z.number().int().min(0) }).strict()).default({}),
      })
      .strict(),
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
    agents: z.record(z.string(), AgentPolicySchema).default({}),
    /**
     * Calls that carry no registered agent identity (a person's own client, or an OAuth client that
     * registered itself): "as_person" keeps the person's own permissions, "deny" refuses them.
     */
    unregistered_clients: z.enum(["as_person", "deny"]).default("as_person"),
    fleet: FleetSchema.optional(),
  })
  .strict()
  .superRefine((p, ctx) => {
    const db = p.fleet?.database;
    if (!db) return;
    for (const [team, t] of Object.entries(db.teams)) {
      if (t.max_concurrent_queries > db.max_concurrent_queries) {
        ctx.addIssue({ code: "custom", path: ["fleet", "database", "teams", team], message: `team ${team} cap exceeds the fleet cap` });
      }
    }
    for (const [name, a] of Object.entries(p.agents)) {
      if (a.team !== undefined && !db.teams[a.team]) {
        ctx.addIssue({ code: "custom", path: ["agents", name, "team"], message: `agent ${name}: team ${a.team} is not listed in fleet.database.teams` });
      }
    }
  });

export type Policy = z.infer<typeof PolicySchema>;
export type RolePolicy = z.infer<typeof RolePolicySchema>;
export type TablePolicy = z.infer<typeof TablePolicySchema>;
export type RowFilter = z.infer<typeof RowFilterSchema>;
export type ActionPolicy = z.infer<typeof ActionSchema>;
export type ParamType = z.infer<typeof ParamTypeSchema>;
export type AgentPolicy = z.infer<typeof AgentPolicySchema>;
export type FleetPolicy = z.infer<typeof FleetSchema>["database"];

/** Who is calling. Comes from the identity source, never from tool arguments. */
export interface Principal {
  subject: string;
  role: string;
  attributes: Record<string, string>;
  /**
   * The registered agent acting for the person (OAuth `act.sub` on HTTP, GDM_AGENT on stdio).
   * Undefined when the person calls with no agent identity.
   */
  agent?: string;
  /** OAuth client the call came through, when known. */
  clientId?: string;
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

/**
 * The stricter of two column modes. mask and aggregate_only restrict in different ways
 * (no value at all vs. only group statistics), so together they leave nothing: deny.
 */
export function meetMode(a: ColumnMode, b: ColumnMode): ColumnMode {
  if (a === b) return a;
  if (a === "allow") return b;
  if (b === "allow") return a;
  return "deny";
}

/**
 * What a person can do through an agent: tables both allow, each column at the stricter mode,
 * the person's row filters, actions both allow. Layer 1 and layer 2 then work on this role
 * exactly as on any other.
 */
export function effectiveRole(role: RolePolicy, agent: AgentPolicy): RolePolicy {
  const tables: RolePolicy["tables"] = {};
  for (const [table, tp] of Object.entries(role.tables)) {
    const ap = agent.tables[table];
    if (!ap) continue;
    const keys = new Set(["*", ...Object.keys(tp.columns), ...Object.keys(ap.columns)]);
    const columns: Record<string, ColumnMode> = {};
    for (const k of keys) {
      const rm = tp.columns[k] ?? tp.columns["*"] ?? "deny";
      const am = ap.columns[k] ?? ap.columns["*"] ?? "deny";
      columns[k] = meetMode(rm, am);
    }
    tables[table] = { columns, ...(tp.row_filter ? { row_filter: tp.row_filter } : {}) };
  }
  return {
    description: role.description,
    tables,
    quotas: role.quotas,
    actions: role.actions.filter((a) => agent.actions.includes(a)),
  };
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
  for (const [name, ag] of Object.entries(policy.agents)) {
    for (const r of ag.used_by_roles) if (!policy.roles[r]) problems.push(`agent ${name}: unknown role ${r}`);
    for (const a of ag.actions) if (!policy.actions[a]) problems.push(`agent ${name}: unknown action ${a}`);
    for (const [table, tp] of Object.entries(ag.tables)) {
      const cols = catalog.get(table);
      if (!cols) {
        problems.push(`agent ${name}: unknown table ${table}`);
        continue;
      }
      for (const col of Object.keys(tp.columns)) {
        if (col !== "*" && !cols.includes(col)) problems.push(`agent ${name}: unknown column ${table}.${col}`);
      }
    }
  }
  for (const [table, key] of Object.entries(policy.entities)) {
    const cols = catalog.get(table);
    if (!cols || !cols.includes(key)) problems.push(`entities: ${table}.${key} not found`);
  }
  return problems;
}
