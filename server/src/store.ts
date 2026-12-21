/**
 * Durable state behind the tools: the hash-chained audit log, action requests, executed refunds and
 * quota reservations. Two implementations: SQLite (state.ts, one file, one machine) and Postgres
 * (pgstate.ts, shared by several servers). See ADR 0010 and ADR 0011.
 *
 * Every check that guards a write runs in the same transaction as the write (`Store.write`), and a
 * state change commits together with its audit entry (`Store.append`).
 */
import { createHash } from "node:crypto";

export interface AuditInput {
  ts: string;
  subject: string;
  role: string;
  /** "mcp" for tool calls, "cli" for approvals. */
  channel: string;
  tool: string;
  args: unknown;
  decision: string;
  reasons: string[];
  rowCount?: number;
  requestId?: string;
  traceId?: string;
  /** Registered agent that acted for the subject, if any. */
  agent?: string;
  /** OAuth client the call came through, if known. */
  clientId?: string;
}

export interface AuditEntry extends AuditInput {
  seq: number;
  prevHash: string;
  hash: string;
}

export type RequestStatus = "pending" | "approved" | "rejected" | "executed";

export interface ActionRequest {
  id: string;
  action: string;
  args: Record<string, unknown>;
  argsHash: string;
  requester: string;
  requesterRole: string;
  /** Agent the request came through; execution must come through the same one. */
  requesterAgent: string | null;
  createdAt: string;
  expiresAt: string;
  status: RequestStatus;
  approvedBy: string | null;
  autoApproved: boolean;
  decidedAt: string | null;
  executedAt: string | null;
  amount: number | null;
  /** Caller-chosen key: the same person sending the same key gets the first request back. */
  idempotencyKey?: string | null;
}

export interface Refund {
  requestId: string;
  orderId: number;
  amount: number;
  reason: string;
  issuedBy: string;
  approvedBy: string;
  issuedAt: string;
}

/**
 * A refund to send to the payment provider (the outbox). Written in the transaction that records
 * the refund and its audit entry; a worker sends it later, with the request id as the provider's
 * idempotency key (ADR 0012).
 */
export interface Payment {
  requestId: string;
  orderId: number;
  amount: number;
  status: "pending" | "sent" | "dead";
  attempts: number;
  nextAttemptAt: string;
  leaseUntil: string | null;
  claimedBy: string | null;
  lastError: string | null;
  providerRef: string | null;
  createdAt: string;
  sentAt: string | null;
}

export interface Usage {
  calls: number;
  rows: number;
}

export interface Reservation {
  id: string;
  subject: string;
  agent?: string;
  tool: string;
  day: string;
  expiresAt: string;
}

/**
 * What a transaction locks before it reads. A lock on something that has no row yet (the first
 * request of the day, the first refund on an order) must still exclude a second transaction, so
 * the Postgres store creates the row first and then locks it.
 */
export type LockKey =
  | { kind: "quota"; subject: string; agent?: string; tool: string; day: string; callLimit: number }
  | { kind: "requests"; requester: string; day: string }
  | { kind: "order"; orderId: number; orderAmount: number };

/** A query holding one of the fleet's database slots (ADR 0014). Times are epoch milliseconds. */
export interface Slot {
  id: string;
  team: string | null;
  priority: "high" | "low";
  serverId: string;
  agent: string | null;
  acquiredAt: number;
  leaseUntil: number;
}

/** A query waiting for a slot. Its server refreshes the lease while it waits. */
export interface Waiter {
  id: string;
  team: string | null;
  priority: "high" | "low";
  serverId: string;
  agent: string | null;
  enqueuedAt: number;
  leaseUntil: number;
}

/** Slot bookkeeping inside one transaction; the ranking itself is in admission.ts. */
export interface FleetTx {
  /** Serializes admission decisions across servers. Taken first in an admission transaction. */
  lock(): Promise<void>;
  /** Deletes slots whose lease ran out and returns them. */
  expireSlots(now: number): Promise<Slot[]>;
  expireWaiters(now: number): Promise<void>;
  addWaiters(ws: Waiter[]): Promise<void>;
  removeWaiters(ids: string[]): Promise<void>;
  refreshWaiters(serverId: string, leaseUntil: number): Promise<void>;
  /** Extends these slots' leases; returns the ids that still exist. */
  renewSlots(ids: string[], leaseUntil: number): Promise<string[]>;
  removeSlots(ids: string[]): Promise<void>;
  waiters(): Promise<Waiter[]>;
  slots(): Promise<{ id: string; team: string | null }[]>;
  addSlots(slots: Slot[]): Promise<void>;
  /** Tells the other servers that slots were freed (delivered when the transaction commits). */
  notify(): Promise<void>;
}

export type Fields = Partial<Record<"approved_by" | "decided_at" | "executed_at", string>>;

/** Reads and writes inside one transaction. */
export interface Tx {
  lock(key: LockKey): Promise<void>;
  /**
   * Today's calls and rows from the audit log, plus calls held by queries still running. Calls that
   * ended busy (no database slot; ADR 0014) are not counted.
   */
  usageToday(subject: string, tool: string, day: string, agent: string | undefined, now: string): Promise<Usage>;
  /** Holds one call until the query's audit entry releases it. */
  reserve(r: Reservation): Promise<void>;
  release(id: string): Promise<void>;
  /** Undoes the day's reservation count of a call that ended busy (Postgres backstop; ADR 0014). */
  unreserve(subject: string, agent: string | undefined, tool: string, day: string): Promise<void>;
  requestsToday(requester: string, action: string, day: string): Promise<{ count: number; autoApprovedTotal: number }>;
  requestByKey(requester: string, key: string): Promise<ActionRequest | undefined>;
  getRequest(id: string): Promise<ActionRequest | undefined>;
  insertRequest(r: ActionRequest): Promise<void>;
  /** Moves a request from `from` to `to`; false if it was no longer in `from`. */
  transition(id: string, from: RequestStatus, to: RequestStatus, fields: Fields): Promise<boolean>;
  refundedTotal(orderId: number): Promise<number>;
  recordRefund(r: Refund): Promise<void>;
  enqueuePayment(p: { requestId: string; orderId: number; amount: number; createdAt: string }): Promise<void>;
  fleet: FleetTx;
}

export interface Store {
  readonly kind: "sqlite" | "postgres";
  /** Runs `fn` in one transaction; commits if it returns, rolls back if it throws. */
  write<T>(fn: (t: Tx) => Promise<T>): Promise<T>;
  /**
   * Runs `fn` and appends the entry it returns, in one transaction: a state change made in `fn`
   * commits with its audit entry, or neither does.
   */
  append(fn: (t: Tx) => Promise<AuditInput>): Promise<AuditEntry>;
  entries(): Promise<AuditEntry[]>;
  verify(): Promise<{ ok: true; count: number } | { ok: false; seq: number; problem: string }>;
  getRequest(id: string): Promise<ActionRequest | undefined>;
  listRequests(status?: RequestStatus): Promise<ActionRequest[]>;
  usageToday(subject: string, tool: string, day: string, agent?: string, now?: string): Promise<Usage>;
  refundedTotal(orderId: number): Promise<number>;
  /** Refunds recorded in the ledger. */
  refunds(): Promise<Refund[]>;
  // The outbox (ADR 0012).
  /** Takes up to `n` payments that are due and not leased by another worker, and leases them. */
  claimPayments(worker: string, n: number, now: string, leaseUntil: string): Promise<Payment[]>;
  paymentSent(requestId: string, providerRef: string, now: string): Promise<void>;
  /** A failed attempt: retry at `nextAttemptAt`, or give up (`null`: the payment is dead). */
  paymentFailed(requestId: string, error: string, nextAttemptAt: string | null): Promise<void>;
  /** Puts a dead payment back in the queue, after someone looked at it. */
  requeuePayment(requestId: string, now: string): Promise<boolean>;
  payments(): Promise<Payment[]>;
  /** The outbox row of one request, if it has one. */
  payment(requestId: string): Promise<Payment | null>;
  /**
   * Calls `cb` when another server freed slots (Postgres LISTEN/NOTIFY). Absent where there is no
   * such channel (SQLite): waiters then only poll. Returns the unsubscribe.
   */
  onFleetChange?(cb: () => void): Promise<() => Promise<void>>;
  close(): Promise<void>;
}

export const GENESIS = "0".repeat(64);

export function sha256(s: string): string {
  return createHash("sha256").update(s).digest("hex");
}

/** JSON with sorted keys, so equal arguments always hash the same. */
export function canonical(v: unknown): string {
  return JSON.stringify(sortKeys(v));
}

function sortKeys(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(sortKeys);
  if (v && typeof v === "object") {
    return Object.fromEntries(Object.keys(v as object).sort().map((k) => [k, sortKeys((v as Record<string, unknown>)[k])]));
  }
  return v;
}

export function auditBody(e: AuditInput & { seq: number }): string {
  return canonical({
    seq: e.seq, ts: e.ts, subject: e.subject, role: e.role, channel: e.channel, tool: e.tool,
    args: e.args ?? null, decision: e.decision, reasons: e.reasons, rowCount: e.rowCount ?? null,
    requestId: e.requestId ?? null, traceId: e.traceId ?? null,
    // Only when present, so entries written before agents existed keep their hashes.
    ...(e.agent !== undefined ? { agent: e.agent } : {}),
    ...(e.clientId !== undefined ? { clientId: e.clientId } : {}),
  });
}

/** Recomputes the chain over entries in seq order. */
export function verifyChain(all: AuditEntry[]): { ok: true; count: number } | { ok: false; seq: number; problem: string } {
  let prev = GENESIS;
  let expectSeq = 1;
  for (const e of all) {
    if (e.seq !== expectSeq) return { ok: false, seq: e.seq, problem: `expected seq ${expectSeq}` };
    if (e.prevHash !== prev) return { ok: false, seq: e.seq, problem: "prev_hash does not match previous entry" };
    const hash = sha256(prev + auditBody(e));
    if (hash !== e.hash) return { ok: false, seq: e.seq, problem: "entry content does not match its hash" };
    prev = e.hash;
    expectSeq++;
  }
  return { ok: true, count: all.length };
}

export function rowToEntry(r: Record<string, unknown>): AuditEntry {
  return {
    seq: Number(r.seq),
    ts: String(r.ts),
    subject: String(r.subject),
    role: String(r.role),
    channel: String(r.channel),
    tool: String(r.tool),
    args: typeof r.args === "string" ? JSON.parse(r.args) : r.args,
    decision: String(r.decision),
    reasons: typeof r.reasons === "string" ? JSON.parse(r.reasons) : r.reasons,
    rowCount: r.row_count == null ? undefined : Number(r.row_count),
    requestId: r.request_id == null ? undefined : String(r.request_id),
    traceId: r.trace_id == null ? undefined : String(r.trace_id),
    ...(r.agent == null ? {} : { agent: String(r.agent) }),
    ...(r.client_id == null ? {} : { clientId: String(r.client_id) }),
    prevHash: String(r.prev_hash),
    hash: String(r.hash),
  };
}

export function rowToRequest(r: Record<string, unknown>): ActionRequest {
  return {
    id: String(r.id),
    action: String(r.action),
    args: typeof r.args === "string" ? JSON.parse(r.args) : (r.args as Record<string, unknown>),
    argsHash: String(r.args_hash),
    requester: String(r.requester),
    requesterRole: String(r.requester_role),
    requesterAgent: r.requester_agent == null ? null : String(r.requester_agent),
    createdAt: String(r.created_at),
    expiresAt: String(r.expires_at),
    status: String(r.status) as RequestStatus,
    approvedBy: r.approved_by == null ? null : String(r.approved_by),
    autoApproved: r.auto_approved === true || Number(r.auto_approved) === 1,
    decidedAt: r.decided_at == null ? null : String(r.decided_at),
    executedAt: r.executed_at == null ? null : String(r.executed_at),
    amount: r.amount == null ? null : Number(r.amount),
    idempotencyKey: r.idempotency_key == null ? null : String(r.idempotency_key),
  };
}

export function rowToPayment(r: Record<string, unknown>): Payment {
  return {
    requestId: String(r.request_id),
    orderId: Number(r.order_id),
    amount: Number(r.amount),
    status: String(r.status) as Payment["status"],
    attempts: Number(r.attempts),
    nextAttemptAt: String(r.next_attempt_at),
    leaseUntil: r.lease_until == null ? null : String(r.lease_until),
    claimedBy: r.claimed_by == null ? null : String(r.claimed_by),
    lastError: r.last_error == null ? null : String(r.last_error),
    providerRef: r.provider_ref == null ? null : String(r.provider_ref),
    createdAt: String(r.created_at),
    sentAt: r.sent_at == null ? null : String(r.sent_at),
  };
}

export function rowToRefund(r: Record<string, unknown>): Refund {
  return {
    requestId: String(r.request_id),
    orderId: Number(r.order_id),
    amount: Number(r.amount),
    reason: String(r.reason),
    issuedBy: String(r.issued_by),
    approvedBy: String(r.approved_by),
    issuedAt: String(r.issued_at),
  };
}

export function rowToSlot(r: Record<string, unknown>): Slot {
  return {
    id: String(r.id),
    team: r.team == null ? null : String(r.team),
    priority: String(r.priority) as Slot["priority"],
    serverId: String(r.server_id),
    agent: r.agent == null ? null : String(r.agent),
    acquiredAt: Number(r.acquired_at),
    leaseUntil: Number(r.lease_until),
  };
}

export function rowToWaiter(r: Record<string, unknown>): Waiter {
  return {
    id: String(r.id),
    team: r.team == null ? null : String(r.team),
    priority: String(r.priority) as Waiter["priority"],
    serverId: String(r.server_id),
    agent: r.agent == null ? null : String(r.agent),
    enqueuedAt: Number(r.enqueued_at),
    leaseUntil: Number(r.lease_until),
  };
}
