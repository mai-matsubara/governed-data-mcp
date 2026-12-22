/**
 * The governed operations behind the MCP tools and the approvals CLI.
 * Every call, allowed or not, ends in exactly one audit entry.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { randomBytes } from "node:crypto";
import { trace, SpanStatusCode, type Span } from "@opentelemetry/api";
import { Admission, type Ticket } from "./admission.js";
import type { Engine, QueryResult, TableDescription } from "./engine.js";
import type { Reason } from "./decide.js";
import { TOOL_NAMES, type ActionPolicy, type Principal, type ToolName } from "./policy.js";
import { canonical, sha256, type ActionRequest, type Payment, type Store, type Tx } from "./store.js";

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
  | "AGENT_MISMATCH"
  | "IDEMPOTENCY_KEY_REUSED";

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
  decision: "allow" | "deny" | "error" | "busy" | "pending" | "approved" | "rejected" | "executed";
  reasons: ServiceReason[];
  [k: string]: unknown;
}

export interface ServiceOptions {
  now?: () => Date;
  /**
   * Fleet admission (ADR 0014). Default: on when the policy has a `fleet` section, with no event
   * log. `false` turns it off.
   */
  admission?: Admission | false;
  /**
   * Benchmark only (ADR 0014): add the call's id (`request_id`, as in the fleet event log) to every
   * query result. Off by default, so agents see the same results as before.
   */
  revealQueryId?: boolean;
}

/** The id of the query call being run, for the benchmark's database-call trace (config.ts). */
export const currentQuery = new AsyncLocalStorage<{ id: string }>();

export class Service {
  private readonly now: () => Date;
  readonly admission: Admission | null;
  private readonly revealQueryId: boolean;

  constructor(
    readonly engine: Engine,
    readonly state: Store,
    opts: ServiceOptions = {},
  ) {
    this.now = opts.now ?? (() => new Date());
    this.revealQueryId = opts.revealQueryId ?? false;
    const fleet = engine.policy.fleet?.database;
    this.admission =
      opts.admission === false ? null : (opts.admission ?? (fleet ? new Admission(state, fleet, { queryTimeoutMs: engine.queryTimeoutMs }) : null));
  }

  /** Team and priority of a call come from the agent's registration, never from the call. */
  private ticket(p: Principal, requestId: string): Ticket {
    const a = p.agent !== undefined ? this.engine.policy.agents[p.agent] : undefined;
    return { requestId, agent: p.agent ?? null, team: a?.team ?? null, priority: a?.priority ?? "low" };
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

  async query(p: Principal, sql: string): Promise<ServiceResult> {
    let queryId: string | undefined;
    const result = await this.audited(p, "mcp", "query", { sql: redactSql(sql) }, async (span, hold) => {
      const role = this.engine.role(p);
      const d = this.engine.policy.defaults;
      const callLimit = role?.quotas.queries_per_day ?? d.queries_per_day;
      const rowLimit = role?.quotas.rows_per_day ?? d.rows_per_day;
      // An agent may have its own, smaller budget per person.
      const aq = p.agent !== undefined ? this.engine.policy.agents[p.agent]?.quotas : undefined;
      const day = this.day();
      const now = this.now().toISOString();
      const id = `Q-${randomBytes(6).toString("hex")}`;
      queryId = id;
      const locks = (t: Tx) =>
        Promise.all([
          t.lock({ kind: "quota", subject: p.subject, tool: "query", day, callLimit }),
          ...(aq && p.agent !== undefined
            ? [t.lock({ kind: "quota", subject: p.subject, agent: p.agent, tool: "query", day, callLimit: aq.queries_per_day ?? callLimit })]
            : []),
        ]);
      const agentDeny = (message: string): ServiceResult => ({ decision: "deny", reasons: [{ code: "QUOTA_EXCEEDED", message, deniedBy: "agent" }] });

      // Check and reserve one call in one transaction; the query's audit entry releases it (ADR 0010).
      const refused = await this.state.write(async (t): Promise<ServiceResult | null> => {
        await locks(t);
        const used = await t.usageToday(p.subject, "query", day, undefined, now);
        if (used.calls >= callLimit) return quota(`daily query limit reached (${callLimit} queries)`);
        if (used.rows >= rowLimit) return quota(`daily row limit reached (${rowLimit} rows)`);
        if (aq && p.agent !== undefined) {
          const au = await t.usageToday(p.subject, "query", day, p.agent, now);
          if (aq.queries_per_day !== undefined && au.calls >= aq.queries_per_day) {
            return agentDeny(`daily query limit of agent ${p.agent} reached (${aq.queries_per_day} queries)`);
          }
          if (aq.rows_per_day !== undefined && au.rows >= aq.rows_per_day) {
            return agentDeny(`daily row limit of agent ${p.agent} reached (${aq.rows_per_day} rows)`);
          }
        }
        await t.reserve({ id, subject: p.subject, agent: p.agent, tool: "query", day, expiresAt: new Date(this.now().getTime() + RESERVATION_TTL_MS).toISOString() });
        return null;
      });
      if (refused) return refused;

      let r: QueryResult;
      const adm = this.admission;
      try {
        r = await currentQuery.run({ id }, () =>
          this.engine.query(p, sql, adm ? { admit: (work, outcome) => adm.run(this.ticket(p, id), work, outcome) } : {}),
        );
      } finally {
        hold.release = id;
      }
      span.setAttribute("gdm.query.tables", (r.analysis?.tables ?? []).join(","));
      const out: ServiceResult = { decision: r.decision, reasons: r.reasons };
      if (r.decision === "busy") {
        // Nothing ran: the call is not charged to the daily quota (its audit entry says busy).
        span.setAttribute("gdm.fleet.busy", r.reasons[0]?.code ?? "");
        hold.effect = async (t) => {
          await t.unreserve(p.subject, p.agent, "query", day);
          return null;
        };
        return Object.assign(out, { retryable: true, retryAfterMs: r.retryAfterMs });
      }
      if (r.decision !== "allow") return out;
      // Rows are charged when the query settles, in its audit entry's transaction: what is left of
      // the budget then is what this result may use, whatever ran meanwhile (ADR 0011).
      hold.effect = async (t) => {
        await locks(t);
        const used = await t.usageToday(p.subject, "query", day, undefined, now);
        let left = rowLimit - used.rows;
        if (aq?.rows_per_day !== undefined && p.agent !== undefined) {
          left = Math.min(left, aq.rows_per_day - (await t.usageToday(p.subject, "query", day, p.agent, now)).rows);
        }
        left = Math.max(0, left);
        let rows = r.rows ?? [];
        let truncated = r.truncated ?? false;
        const settled: ServiceResult = { ...out };
        if (rows.length > left) {
          rows = rows.slice(0, left);
          truncated = true;
          settled.notes = [`result cut to the ${left} rows left in today's row quota`];
        }
        return Object.assign(settled, { columns: r.columns, rows, rowCount: rows.length, truncated });
      };
      return out;
    });
    return this.revealQueryId && queryId !== undefined ? { ...result, request_id: queryId } : result;
  }

  // ---- actions ------------------------------------------------------------

  requestAction(p: Principal, action: string, args: Record<string, unknown>, idempotencyKey?: string): Promise<ServiceResult> {
    const logged = idempotencyKey === undefined ? { action, args } : { action, args, idempotencyKey };
    return this.audited(p, "mcp", "request_action", logged, async (_span, hold) => {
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
      if (idempotencyKey !== undefined && (!idempotencyKey.trim() || idempotencyKey.length > 200)) {
        return deny("INVALID_ARGUMENTS", "idempotency_key must be a non-empty string (max 200 chars)");
      }

      // A retry with the same key gets the first request back instead of a second one.
      const prior = idempotencyKey !== undefined ? await this.state.write((t) => t.requestByKey(p.subject, idempotencyKey)) : undefined;
      if (prior) return this.replayed(p, prior, action, args);

      const day = this.day();
      const before = await this.state.write((t) => t.requestsToday(p.subject, action, day));
      if (a.limits.per_day_count !== undefined && before.count >= a.limits.per_day_count) {
        return deny("DAILY_LIMIT", `at most ${a.limits.per_day_count} ${action} requests per day`);
      }

      if (action === "issue_refund") {
        const checked = await this.checkRefund(p, args);
        if ("decision" in checked) return checked;
      }

      // The key, the count and the auto-approved total are read again in the transaction that
      // inserts the request, under a lock on (requester, day) (ADR 0010, ADR 0011).
      const amount = typeof args.amount === "number" ? args.amount : null;
      const now = this.now();
      hold.effect = async (t): Promise<ServiceResult> => {
        await t.lock({ kind: "requests", requester: p.subject, day });
        const raced = idempotencyKey !== undefined ? await t.requestByKey(p.subject, idempotencyKey) : undefined;
        if (raced) return this.replayed(p, raced, action, args);
        const today = await t.requestsToday(p.subject, action, day);
        if (a.limits.per_day_count !== undefined && today.count >= a.limits.per_day_count) {
          return deny("DAILY_LIMIT", `at most ${a.limits.per_day_count} ${action} requests per day`);
        }
        const auto =
          amount !== null &&
          amount < a.approval.auto_approve_below &&
          today.autoApprovedTotal + amount <= a.approval.daily_auto_approved_total;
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
          idempotencyKey: idempotencyKey ?? null,
        };
        await t.insertRequest(req);
        return {
          decision: auto ? "approved" : "pending",
          reasons: [],
          requestId: req.id,
          expiresAt: req.expiresAt,
          message: auto
            ? `Approved automatically (below ${a.approval.auto_approve_below}). Call execute_action with the same arguments.`
            : `Waiting for a person with role ${a.approval.approver_roles.join(" or ")} to approve it outside this chat. Then call execute_action with the same arguments.`,
        };
      };
      return { decision: "error", reasons: [] }; // replaced by the effect's result
    }, (r) => (typeof r.requestId === "string" ? r.requestId : undefined));
  }

  actionStatus(p: Principal, requestId: string): Promise<ServiceResult> {
    return this.audited(p, "mcp", "action_status", { requestId }, async () => {
      const r = await this.state.getRequest(requestId);
      if (!r || r.requester !== p.subject) return deny("UNKNOWN_REQUEST", `no request ${requestId} of yours`);
      const pay = r.action === "issue_refund" ? await this.state.payment(r.id) : null;
      return { decision: "allow", reasons: [], request: { ...publicRequest(r, this.now()), ...(pay ? paymentStatus(pay) : {}) } };
    }, () => requestId);
  }

  executeAction(p: Principal, requestId: string, args: Record<string, unknown>): Promise<ServiceResult> {
    return this.audited(p, "mcp", "execute_action", { requestId, args }, async (_span, hold) => {
      const r = await this.state.getRequest(requestId);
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
      let orderAmount = 0;
      if (r.action === "issue_refund") {
        const checked = await this.checkRefund(p, args);
        if ("decision" in checked) return checked;
        orderAmount = checked.orderAmount;
      }
      const ts = this.now().toISOString();
      // What is left on the order is read again in the transaction that records the refund, under a
      // lock on the order, so two refunds executed together, on any server, cannot both fit in the
      // same remainder (ADR 0010, ADR 0011). The order's amount comes from the lookup above.
      hold.effect = async (t): Promise<ServiceResult> => {
        if (r.action === "issue_refund") await t.lock({ kind: "order", orderId: Number(args.order_id), orderAmount });
        if ((await t.getRequest(r.id))?.status !== "approved") {
          return deny("ALREADY_EXECUTED", `request ${requestId} was already executed`);
        }
        if (r.action === "issue_refund") {
          const left = orderAmount - (await t.refundedTotal(Number(args.order_id)));
          if (Number(args.amount) > left + 1e-9) {
            return deny("AMOUNT_EXCEEDS_ORDER", `refund ${Number(args.amount)} exceeds the refundable amount ${left.toFixed(2)}`);
          }
        }
        if (!(await t.transition(r.id, "approved", "executed", { executed_at: ts }))) {
          return deny("ALREADY_EXECUTED", `request ${requestId} was already executed`);
        }
        if (r.action === "issue_refund") {
          await t.recordRefund({
            requestId: r.id,
            orderId: Number(args.order_id),
            amount: Number(args.amount),
            reason: String(args.reason),
            issuedBy: p.subject,
            approvedBy: r.approvedBy ?? "",
            issuedAt: ts,
          });
          // The money moves later: a worker sends this to the payment provider (ADR 0012).
          await t.enqueuePayment({ requestId: r.id, orderId: Number(args.order_id), amount: Number(args.amount), createdAt: ts });
        }
        return {
          decision: "executed",
          reasons: [],
          requestId: r.id,
          action: r.action,
          args,
          ...(r.action === "issue_refund" ? { payment: "queued", message: "Refund recorded; the payment is sent to the provider shortly." } : {}),
        };
      };
      return { decision: "error", reasons: [] }; // replaced by the effect's result
    }, () => requestId);
  }

  // ---- approvals (CLI only; there is no MCP tool for this) ----------------

  decide(approver: Principal, requestId: string, verdict: "approve" | "reject"): Promise<ServiceResult> {
    return this.audited(approver, "cli", verdict, { requestId }, async (_span, hold) => {
      const r = await this.state.getRequest(requestId);
      if (!r) return deny("UNKNOWN_REQUEST", `no request ${requestId}`);
      const a = this.engine.policy.actions[r.action];
      if (!a || !a.approval.approver_roles.includes(approver.role)) {
        return deny("NOT_AN_APPROVER", `role ${approver.role} cannot approve ${r.action}`);
      }
      if (approver.subject === r.requester) return deny("SELF_APPROVAL", "requesters cannot approve their own requests");
      if (this.now().toISOString() > r.expiresAt) return deny("EXPIRED", `request ${requestId} expired at ${r.expiresAt}`);
      const to = verdict === "approve" ? "approved" : "rejected";
      const decidedAt = this.now().toISOString();
      hold.effect = async (t): Promise<ServiceResult> => {
        const ok = await t.transition(r.id, "pending", to, { approved_by: approver.subject, decided_at: decidedAt });
        if (!ok) return deny("NOT_PENDING", `request ${requestId} is ${(await t.getRequest(r.id))?.status ?? r.status}, not pending`);
        return { decision: to, reasons: [], requestId: r.id };
      };
      return { decision: "error", reasons: [] }; // replaced by the effect's result
    }, () => requestId);
  }

  // ---- helpers ------------------------------------------------------------

  /** The answer to a retried request_action: the first request, if the retry is the same request. */
  private replayed(p: Principal, prior: ActionRequest, action: string, args: Record<string, unknown>): ServiceResult {
    if (prior.action !== action || prior.argsHash !== argsHash(action, args) || (prior.requesterAgent ?? null) !== (p.agent ?? null)) {
      return deny("IDEMPOTENCY_KEY_REUSED", "this idempotency_key was already used for a different request; use a new key");
    }
    return {
      decision: prior.status,
      reasons: [],
      requestId: prior.id,
      expiresAt: prior.expiresAt,
      replayed: true,
      message: `Request ${prior.id} was already made with this idempotency_key; no new request was created.`,
    };
  }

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

  /** Checks a refund against the order the requester can see; returns the order's amount if it fits. */
  private async checkRefund(p: Principal, args: Record<string, unknown>): Promise<ServiceResult | { orderAmount: number }> {
    const orderId = Number(args.order_id);
    const amount = Number(args.amount);
    // Visibility is decided by the requester's own database: same row filter as their queries.
    const rows = await this.engine.lookup(p, "SELECT amount, status FROM orders WHERE order_id = $1", [orderId]);
    const order = rows[0];
    if (!order) return deny("ORDER_NOT_VISIBLE", `order ${orderId} does not exist or is not visible to you`);
    if (order.status === "cancelled") return deny("INVALID_ARGUMENTS", `order ${orderId} was cancelled`);
    const already = await this.state.refundedTotal(orderId);
    if (amount > Number(order.amount) - Number(already) + 1e-9) {
      return deny("AMOUNT_EXCEEDS_ORDER", `refund ${amount} exceeds the refundable amount ${(Number(order.amount) - Number(already)).toFixed(2)}`);
    }
    if (amount <= 0) return deny("INVALID_ARGUMENTS", "amount must be positive");
    return { orderAmount: Number(order.amount) };
  }

  private day(): string {
    return this.now().toISOString().slice(0, 10);
  }

  private async audited(
    p: Principal,
    channel: string,
    tool: string,
    args: unknown,
    fn: (span: Span, hold: Hold) => Promise<ServiceResult>,
    requestIdOf: (r: ServiceResult) => string | undefined = () => undefined,
  ): Promise<ServiceResult> {
    return tracer.startActiveSpan(`gdm.${tool}`, async (span) => {
      span.setAttributes({ "gdm.subject": p.subject, "gdm.role": p.role, "gdm.tool": tool, "gdm.channel": channel });
      if (p.agent !== undefined) span.setAttributes({ "gdm.agent": p.agent, "gdm.delegation": `${p.agent} for ${p.subject}` });
      if (p.clientId) span.setAttribute("gdm.client_id", p.clientId);
      let result: ServiceResult;
      const hold: Hold = {};
      try {
        result = (channel === "mcp" ? this.agentGate(p, tool) : null) ?? (await fn(span, hold));
      } catch (err) {
        result = { decision: "error", reasons: [{ code: "QUERY_FAILED", message: String((err as Error).message ?? err) }] };
        hold.effect = undefined;
        span.recordException(err as Error);
        span.setStatus({ code: SpanStatusCode.ERROR });
      }
      // The state change (if any) and the audit entry commit in one transaction. If the audit
      // entry cannot be written, the change is rolled back and the call fails without an answer.
      const entry = await this.state.append(async (t) => {
        if (hold.release !== undefined) await t.release(hold.release);
        const changed = await hold.effect?.(t);
        if (changed) result = changed;
        return {
          ts: this.now().toISOString(),
          subject: p.subject,
          role: p.role,
          channel,
          tool,
          args,
          decision: result.decision,
          reasons: result.reasons.map((r) => r.code),
          rowCount: typeof result.rowCount === "number" ? result.rowCount : undefined,
          requestId: requestIdOf(result),
          traceId: span.isRecording() ? span.spanContext().traceId : undefined,
          agent: p.agent,
          clientId: p.clientId,
        };
      });
      span.setAttributes({ "gdm.decision": result.decision, "gdm.reason_codes": entry.reasons.join(",") });
      if (entry.rowCount !== undefined) span.setAttribute("gdm.row_count", entry.rowCount);
      span.setAttribute("gdm.audit_seq", entry.seq);
      span.end();
      return { ...result, auditSeq: entry.seq };
    });
  }
}

/**
 * Work that must commit with the call's audit entry: `release` names the quota reservation the
 * entry settles; `effect` makes the state change and returns the call's final result.
 */
interface Hold {
  release?: string;
  effect?: (t: Tx) => Promise<ServiceResult | null>;
}

/** How long a running query's quota reservation counts if its process dies before settling it. */
const RESERVATION_TTL_MS = 10 * 60_000;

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

/**
 * Where an executed refund's money is (ADR 0012): queued (recorded, not yet accepted by the
 * provider), sent (the provider accepted it), or dead (gave up; a person must look at it).
 */
function paymentStatus(p: Payment) {
  const payment = p.status === "pending" ? "queued" : p.status;
  return {
    payment,
    ...(p.status === "sent" ? { paymentSentAt: p.sentAt } : {}),
  };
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
