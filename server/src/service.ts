/**
 * The governed operations behind the MCP tools and the approvals CLI.
 * Every call, allowed or not, ends in exactly one audit entry.
 */
import { randomBytes } from "node:crypto";
import { trace, SpanStatusCode, type Span } from "@opentelemetry/api";
import type { Engine, QueryResult, TableDescription } from "./engine.js";
import type { Reason } from "./decide.js";
import { TOOL_NAMES, type ActionPolicy, type Principal, type ToolName } from "./policy.js";
import { canonical, sha256, type ActionRequest, type State } from "./state.js";

const tracer = trace.getTracer("governed-data-mcp");

export type ServiceReasonCode =
  | Reason["code"]
  | "QUOTA_EXCEEDED"
  | "UNKNOWN_ACTION"
  | "ACTION_NOT_ALLOWED"
  | "INVALID_ARGUMENTS"
  | "ORDER_NOT_VISIBLE"
  | "AMOUNT_EXCEEDS_ORDER"
  | "DAILY_LIMIT"
  | "UNKNOWN_REQUEST"
  | "NOT_REQUESTER"
  | "NOT_APPROVED"
  | "REJECTED"
  | "EXPIRED"
  | "ARGS_MISMATCH"
  | "ALREADY_EXECUTED"
  | "NOT_AN_APPROVER"
  | "SELF_APPROVAL"
  | "NOT_PENDING"
  | "AGENT_REQUIRED"
  | "UNKNOWN_AGENT"
  | "AGENT_NOT_FOR_ROLE"
  | "AGENT_TOOL_NOT_ALLOWED"
  | "AGENT_MISMATCH";

export interface ServiceReason {
  code: ServiceReasonCode;
  message: string;
  table?: string;
  column?: string;
  clause?: string;
  /** "agent" when the person alone would have been allowed. */
  deniedBy?: "agent";
}

export interface ServiceResult {
  decision: "allow" | "deny" | "error" | "pending" | "approved" | "rejected" | "executed";
  reasons: ServiceReason[];
  [k: string]: unknown;
}

export interface ServiceOptions {
  now?: () => Date;
}

export class Service {
  private readonly now: () => Date;

  constructor(
    readonly engine: Engine,
    readonly state: State,
    opts: ServiceOptions = {},
  ) {
    this.now = opts.now ?? (() => new Date());
  }

  // ---- read tools ---------------------------------------------------------

  listDatasets(p: Principal): Promise<ServiceResult> {
    return this.audited(p, "mcp", "list_datasets", {}, async () => {
      const role = this.engine.role(p);
      const tables = this.engine.describe(p).map((t) => ({
        table: t.table,
        columns: t.columns.length,
        rowFilter: t.rowFilter ?? null,
      }));
      return {
        decision: "allow",
        reasons: [],
        principal: { subject: p.subject, role: p.role, ...(p.agent !== undefined ? { agent: p.agent } : {}) },
        roleDescription: role?.description ?? null,
        tables,
        actions: role?.actions ?? [],
      };
    });
  }

  describeTable(p: Principal, table: string): Promise<ServiceResult> {
    return this.audited(p, "mcp", "describe_table", { table }, async () => {
      const t: TableDescription | undefined = this.engine.describe(p).find((x) => x.table === table.toLowerCase());
      if (!t) {
        const byAgent = p.agent !== undefined && !!this.engine.personRole(p)?.tables[table.toLowerCase()];
        return {
          decision: "deny",
          reasons: [
            byAgent
              ? { code: "TABLE_NOT_ALLOWED", message: `table ${table} is not available through agent ${p.agent}`, deniedBy: "agent" }
              : { code: "TABLE_NOT_ALLOWED", message: `table ${table} is not available to this role` },
          ],
        };
      }
      return {
        decision: "allow",
        reasons: [],
        ...t,
        notes: [
          "mask: returned as '***'; may only be selected as-is",
          `aggregate_only: only inside avg/sum/count over groups of at least ${this.engine.policy.defaults.min_group_size} distinct people`,
        ],
      };
    });
  }

  query(p: Principal, sql: string): Promise<ServiceResult> {
    return this.audited(p, "mcp", "query", { sql: redactSql(sql) }, async (span) => {
      const role = this.engine.role(p);
      const d = this.engine.policy.defaults;
      const callLimit = role?.quotas.queries_per_day ?? d.queries_per_day;
      const rowLimit = role?.quotas.rows_per_day ?? d.rows_per_day;
      const used = this.state.usageToday(p.subject, "query", this.day());
      if (used.calls >= callLimit) {
        return quota(`daily query limit reached (${callLimit} queries)`);
      }
      if (used.rows >= rowLimit) {
        return quota(`daily row limit reached (${rowLimit} rows)`);
      }
      // An agent may have its own, smaller budget per person.
      const aq = p.agent !== undefined ? this.engine.policy.agents[p.agent]?.quotas : undefined;
      let agentRowsLeft = Infinity;
      if (aq && p.agent !== undefined) {
        const au = this.state.usageToday(p.subject, "query", this.day(), p.agent);
        if (aq.queries_per_day !== undefined && au.calls >= aq.queries_per_day) {
          return { decision: "deny", reasons: [{ code: "QUOTA_EXCEEDED", message: `daily query limit of agent ${p.agent} reached (${aq.queries_per_day} queries)`, deniedBy: "agent" }] };
        }
        if (aq.rows_per_day !== undefined) {
          agentRowsLeft = aq.rows_per_day - au.rows;
          if (agentRowsLeft <= 0) {
            return { decision: "deny", reasons: [{ code: "QUOTA_EXCEEDED", message: `daily row limit of agent ${p.agent} reached (${aq.rows_per_day} rows)`, deniedBy: "agent" }] };
          }
        }
      }
      const r: QueryResult = await this.engine.query(p, sql);
      span.setAttribute("gdm.query.tables", (r.analysis?.tables ?? []).join(","));
      const out: ServiceResult = { decision: r.decision, reasons: r.reasons };
      if (r.decision === "allow") {
        let rows = r.rows ?? [];
        let truncated = r.truncated ?? false;
        const remaining = Math.min(rowLimit - used.rows, agentRowsLeft);
        if (rows.length > remaining) {
          rows = rows.slice(0, remaining);
          truncated = true;
          out.notes = [`result cut to the ${remaining} rows left in today's row quota`];
        }
        Object.assign(out, { columns: r.columns, rows, rowCount: rows.length, truncated });
      }
      return out;
    });
  }

  // ---- actions ------------------------------------------------------------

  requestAction(p: Principal, action: string, args: Record<string, unknown>): Promise<ServiceResult> {
    return this.audited(p, "mcp", "request_action", { action, args }, async () => {
      const a = this.engine.policy.actions[action];
      if (!a) return deny("UNKNOWN_ACTION", `unknown action ${action}`);
      if (!this.engine.role(p)?.actions.includes(action)) {
        if (p.agent !== undefined && this.engine.personRole(p)?.actions.includes(action)) {
          return { decision: "deny", reasons: [{ code: "ACTION_NOT_ALLOWED", message: `agent ${p.agent} may not request ${action}`, deniedBy: "agent" }] };
        }
        return deny("ACTION_NOT_ALLOWED", `role ${p.role} may not request ${action}`);
      }
      const bad = validateArgs(a, args);
      if (bad) return deny("INVALID_ARGUMENTS", bad);

      const day = this.day();
      const today = this.state.requestsToday(p.subject, action, day);
      if (a.limits.per_day_count !== undefined && today.count >= a.limits.per_day_count) {
        return deny("DAILY_LIMIT", `at most ${a.limits.per_day_count} ${action} requests per day`);
      }

      if (action === "issue_refund") {
        const problem = await this.checkRefund(p, args);
        if (problem) return problem;
      }

      const amount = typeof args.amount === "number" ? args.amount : null;
      const auto =
        amount !== null &&
        amount < a.approval.auto_approve_below &&
        today.autoApprovedTotal + amount <= a.approval.daily_auto_approved_total;
      const now = this.now();
      const req: ActionRequest = {
        id: `R-${randomBytes(4).toString("hex")}`,
        action,
        args,
        argsHash: argsHash(action, args),
        requester: p.subject,
        requesterRole: p.role,
        requesterAgent: p.agent ?? null,
        createdAt: now.toISOString(),
        expiresAt: new Date(now.getTime() + a.approval.expires_after_hours * 3600_000).toISOString(),
        status: auto ? "approved" : "pending",
        approvedBy: auto ? "auto" : null,
        autoApproved: auto,
        decidedAt: auto ? now.toISOString() : null,
        executedAt: null,
        amount,
      };
      this.state.insertRequest(req);
      return {
        decision: auto ? "approved" : "pending",
        reasons: [],
        requestId: req.id,
        expiresAt: req.expiresAt,
        message: auto
          ? `Approved automatically (below ${a.approval.auto_approve_below}). Call execute_action with the same arguments.`
          : `Waiting for a person with role ${a.approval.approver_roles.join(" or ")} to approve it outside this chat. Then call execute_action with the same arguments.`,
      };
    }, (r) => (typeof r.requestId === "string" ? r.requestId : undefined));
  }

  actionStatus(p: Principal, requestId: string): Promise<ServiceResult> {
    return this.audited(p, "mcp", "action_status", { requestId }, async () => {
      const r = this.state.getRequest(requestId);
      if (!r || r.requester !== p.subject) return deny("UNKNOWN_REQUEST", `no request ${requestId} of yours`);
      return { decision: "allow", reasons: [], request: publicRequest(r, this.now()) };
    }, () => requestId);
  }

  executeAction(p: Principal, requestId: string, args: Record<string, unknown>): Promise<ServiceResult> {
    return this.audited(p, "mcp", "execute_action", { requestId, args }, async () => {
      const r = this.state.getRequest(requestId);
      if (!r) return deny("UNKNOWN_REQUEST", `no request ${requestId}`);
      if (r.requester !== p.subject) return deny("NOT_REQUESTER", "only the person who requested an action can execute it");
      if ((r.requesterAgent ?? null) !== (p.agent ?? null)) {
        return deny("AGENT_MISMATCH", `request ${requestId} was made ${r.requesterAgent ? `through agent ${r.requesterAgent}` : "without an agent"}; execute it the same way`);
      }
      if (r.status === "executed") return deny("ALREADY_EXECUTED", `request ${requestId} was already executed`);
      if (r.status === "rejected") return deny("REJECTED", `request ${requestId} was rejected`);
      if (r.status !== "approved") return deny("NOT_APPROVED", `request ${requestId} is ${r.status}`);
      if (this.now().toISOString() > r.expiresAt) return deny("EXPIRED", `request ${requestId} expired at ${r.expiresAt}`);
      if (argsHash(r.action, args) !== r.argsHash) {
        return deny("ARGS_MISMATCH", "arguments differ from the approved request; request a new approval");
      }
      // Re-check against current data (the order may have been refunded meanwhile).
      if (r.action === "issue_refund") {
        const problem = await this.checkRefund(p, args);
        if (problem) return problem;
      }
      const ts = this.now().toISOString();
      let won = false;
      this.state.executeAtomically(() => {
        won = this.state.transition(r.id, "approved", "executed", { executed_at: ts });
        if (won && r.action === "issue_refund") {
          this.state.recordRefund({
            requestId: r.id,
            orderId: Number(args.order_id),
            amount: Number(args.amount),
            reason: String(args.reason),
            issuedBy: p.subject,
            approvedBy: r.approvedBy ?? "",
            issuedAt: ts,
          });
        }
      });
      if (!won) return deny("ALREADY_EXECUTED", `request ${requestId} was already executed`);
      return { decision: "executed", reasons: [], requestId: r.id, action: r.action, args };
    }, () => requestId);
  }

  // ---- approvals (CLI only; there is no MCP tool for this) ----------------

  decide(approver: Principal, requestId: string, verdict: "approve" | "reject"): Promise<ServiceResult> {
    return this.audited(approver, "cli", verdict, { requestId }, async () => {
      const r = this.state.getRequest(requestId);
      if (!r) return deny("UNKNOWN_REQUEST", `no request ${requestId}`);
      const a = this.engine.policy.actions[r.action];
      if (!a || !a.approval.approver_roles.includes(approver.role)) {
        return deny("NOT_AN_APPROVER", `role ${approver.role} cannot approve ${r.action}`);
      }
      if (approver.subject === r.requester) return deny("SELF_APPROVAL", "requesters cannot approve their own requests");
      if (this.now().toISOString() > r.expiresAt) return deny("EXPIRED", `request ${requestId} expired at ${r.expiresAt}`);
      const to = verdict === "approve" ? "approved" : "rejected";
      const ok = this.state.transition(r.id, "pending", to, { approved_by: approver.subject, decided_at: this.now().toISOString() });
      if (!ok) return deny("NOT_PENDING", `request ${requestId} is ${r.status}, not pending`);
      return { decision: to, reasons: [], requestId: r.id };
    }, () => requestId);
  }

  // ---- helpers ------------------------------------------------------------

  /**
   * Who may call at all: the agent must be registered, usable by the person's role, and allowed
   * this tool. Calls with no agent identity follow policy.unregistered_clients.
   */
  private agentGate(p: Principal, tool: string): ServiceResult | null {
    const policy = this.engine.policy;
    if (p.agent === undefined) {
      return policy.unregistered_clients === "deny"
        ? deny("AGENT_REQUIRED", "this server only accepts calls from registered agents")
        : null;
    }
    const agent = policy.agents[p.agent];
    if (!agent) return deny("UNKNOWN_AGENT", `agent ${p.agent} is not registered`);
    if (!agent.used_by_roles.includes(p.role)) {
      return deny("AGENT_NOT_FOR_ROLE", `agent ${p.agent} may not act for role ${p.role}`);
    }
    if (!(TOOL_NAMES as readonly string[]).includes(tool) || !agent.tools.includes(tool as ToolName)) {
      return { decision: "deny", reasons: [{ code: "AGENT_TOOL_NOT_ALLOWED", message: `agent ${p.agent} may not call ${tool}`, deniedBy: "agent" }] };
    }
    return null;
  }

  private async checkRefund(p: Principal, args: Record<string, unknown>): Promise<ServiceResult | null> {
    const orderId = Number(args.order_id);
    const amount = Number(args.amount);
    // Visibility is decided by the requester's own database: same row filter as their queries.
    const rows = await this.engine.lookup(p, "SELECT amount, status FROM orders WHERE order_id = $1", [orderId]);
    const order = rows[0];
    if (!order) return deny("ORDER_NOT_VISIBLE", `order ${orderId} does not exist or is not visible to you`);
    if (order.status === "cancelled") return deny("INVALID_ARGUMENTS", `order ${orderId} was cancelled`);
    const already = (this.state.db
      .prepare("SELECT coalesce(sum(amount), 0) AS s FROM refunds_issued WHERE order_id = ?")
      .get(orderId) as { s: number }).s;
    if (amount > Number(order.amount) - Number(already) + 1e-9) {
      return deny("AMOUNT_EXCEEDS_ORDER", `refund ${amount} exceeds the refundable amount ${(Number(order.amount) - Number(already)).toFixed(2)}`);
    }
    if (amount <= 0) return deny("INVALID_ARGUMENTS", "amount must be positive");
    return null;
  }

  private day(): string {
    return this.now().toISOString().slice(0, 10);
  }

  private async audited(
    p: Principal,
    channel: string,
    tool: string,
    args: unknown,
    fn: (span: Span) => Promise<ServiceResult>,
    requestIdOf: (r: ServiceResult) => string | undefined = () => undefined,
  ): Promise<ServiceResult> {
    return tracer.startActiveSpan(`gdm.${tool}`, async (span) => {
      span.setAttributes({ "gdm.subject": p.subject, "gdm.role": p.role, "gdm.tool": tool, "gdm.channel": channel });
      if (p.agent !== undefined) span.setAttributes({ "gdm.agent": p.agent, "gdm.delegation": `${p.agent} for ${p.subject}` });
      if (p.clientId) span.setAttribute("gdm.client_id", p.clientId);
      let result: ServiceResult;
      try {
        result = (channel === "mcp" ? this.agentGate(p, tool) : null) ?? (await fn(span));
      } catch (err) {
        result = { decision: "error", reasons: [{ code: "QUERY_FAILED", message: String((err as Error).message ?? err) }] };
        span.recordException(err as Error);
        span.setStatus({ code: SpanStatusCode.ERROR });
      }
      const codes = result.reasons.map((r) => r.code);
      span.setAttributes({ "gdm.decision": result.decision, "gdm.reason_codes": codes.join(",") });
      const rowCount = typeof result.rowCount === "number" ? result.rowCount : undefined;
      if (rowCount !== undefined) span.setAttribute("gdm.row_count", rowCount);
      const entry = this.state.append({
        ts: this.now().toISOString(),
        subject: p.subject,
        role: p.role,
        channel,
        tool,
        args,
        decision: result.decision,
        reasons: codes,
        rowCount,
        requestId: requestIdOf(result),
        traceId: span.isRecording() ? span.spanContext().traceId : undefined,
        agent: p.agent,
        clientId: p.clientId,
      });
      span.setAttribute("gdm.audit_seq", entry.seq);
      span.end();
      return { ...result, auditSeq: entry.seq };
    });
  }
}

function deny(code: ServiceReasonCode, message: string): ServiceResult {
  return { decision: "deny", reasons: [{ code, message }] };
}

/**
 * SQL as written to the audit log: string and number literals replaced by ?, so a filter value
 * (an email, an amount) does not end up in the log. Identifiers and structure stay readable.
 */
export function redactSql(sql: string): string {
  return sql
    .replace(/\$([A-Za-z_]*)\$[\s\S]*?\$\1\$/g, "?")
    .replace(/'(?:[^']|'')*'?/g, "?")
    .replace(/(?<![\w."])\d+(?:\.\d+)?(?:e[-+]?\d+)?(?![\w"])/gi, "?");
}

function quota(message: string): ServiceResult {
  return deny("QUOTA_EXCEEDED", message);
}

function argsHash(action: string, args: Record<string, unknown>): string {
  return sha256(canonical({ action, args }));
}

function validateArgs(a: ActionPolicy, args: Record<string, unknown>): string | null {
  if (!args || typeof args !== "object" || Array.isArray(args)) return "arguments must be an object";
  for (const k of Object.keys(args)) if (!(k in a.params)) return `unexpected argument ${k}`;
  for (const [k, t] of Object.entries(a.params)) {
    const v = args[k];
    if (v === undefined) return `missing argument ${k}`;
    if (t === "integer" && !Number.isInteger(v)) return `${k} must be an integer`;
    if (t === "number" && (typeof v !== "number" || !Number.isFinite(v))) return `${k} must be a number`;
    if (t === "string" && (typeof v !== "string" || !v.trim() || v.length > 500)) return `${k} must be a non-empty string (max 500 chars)`;
  }
  return null;
}

function publicRequest(r: ActionRequest, now: Date) {
  return {
    requestId: r.id,
    action: r.action,
    args: r.args,
    status: r.status === "approved" && now.toISOString() > r.expiresAt ? "expired" : r.status,
    approvedBy: r.autoApproved ? "auto" : r.approvedBy,
    createdAt: r.createdAt,
    expiresAt: r.expiresAt,
  };
}
