/**
 * Sending recorded refunds to the payment provider, and checking afterwards that both sides agree
 * (ADR 0012).
 *
 * The refund's transaction writes an outbox row with the ledger entry and the audit entry. A worker
 * leases due rows, sends each with the request id as the Idempotency-Key, and marks it sent. Any
 * failure, a timeout included, means "outcome unknown": the row is retried later with the same
 * key, so the provider either records it then or recognizes it and returns the first result.
 * Delivery is at least once; the key makes the provider's effect happen once.
 */
import { hostname } from "node:os";
import type { Payment, Store } from "./store.js";

export interface WorkerOptions {
  store: Store;
  providerUrl: string;
  workerId?: string;
  batch?: number;
  /** Per call; an answer later than this is treated as unknown and retried. */
  timeoutMs?: number;
  /** How long a claimed row is this worker's; after that another worker may take it. */
  leaseMs?: number;
  /** Attempts before a payment goes to the dead state for a person to look at. */
  maxAttempts?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  // Faults, for tests: send the same payment twice at once; exit right after the provider
  // accepted a payment, before marking it sent.
  duplicate?: number;
  crashAfterSend?: number;
  random?: () => number;
  now?: () => Date;
  exit?: (code: number) => never;
  log?: (line: string) => void;
}

export interface Pass {
  claimed: number;
  sent: number;
  retried: number;
  dead: number;
}

class NonRetryable extends Error {}

export async function workOnce(o: WorkerOptions): Promise<Pass> {
  const now = (o.now ?? (() => new Date()))();
  const id = o.workerId ?? `${hostname()}:${process.pid}`;
  const leaseUntil = new Date(now.getTime() + (o.leaseMs ?? 30_000)).toISOString();
  const claimed = await o.store.claimPayments(id, o.batch ?? 10, now.toISOString(), leaseUntil);
  const pass: Pass = { claimed: claimed.length, sent: 0, retried: 0, dead: 0 };
  await Promise.all(claimed.map((p) => sendOne(o, p, pass)));
  return pass;
}

async function sendOne(o: WorkerOptions, p: Payment, pass: Pass) {
  const random = o.random ?? Math.random;
  const send = async () => {
    const res = await fetch(new URL("/refunds", o.providerUrl), {
      method: "POST",
      headers: { "content-type": "application/json", "idempotency-key": p.requestId },
      body: JSON.stringify({ order_id: p.orderId, amount: p.amount, reference: p.requestId }),
      signal: AbortSignal.timeout(o.timeoutMs ?? 2000),
    });
    const body = (await res.json().catch(() => ({}))) as { id?: string; error?: string };
    if (res.ok && body.id) return body.id;
    if (res.status === 409 || res.status === 400) throw new NonRetryable(`${res.status} ${body.error ?? ""}`.trim());
    throw new Error(`${res.status} ${body.error ?? ""}`.trim());
  };
  try {
    const tries = random() < (o.duplicate ?? 0) ? [send(), send()] : [send()];
    const settled = await Promise.allSettled(tries);
    const ok = settled.find((s): s is PromiseFulfilledResult<string> => s.status === "fulfilled");
    if (!ok) throw (settled[0] as PromiseRejectedResult).reason;
    if (random() < (o.crashAfterSend ?? 0)) {
      o.log?.(`crashing after the provider accepted ${p.requestId}, before marking it sent`);
      (o.exit ?? ((c: number) => process.exit(c)))(70);
    }
    await o.store.paymentSent(p.requestId, ok.value, new Date().toISOString());
    pass.sent++;
  } catch (e) {
    const err = e instanceof Error ? `${e.name === "TimeoutError" ? "timeout: " : ""}${e.message}` : String(e);
    const give = e instanceof NonRetryable || p.attempts >= (o.maxAttempts ?? 8);
    if (give) {
      await o.store.paymentFailed(p.requestId, err, null);
      pass.dead++;
      o.log?.(`${p.requestId}: dead after ${p.attempts} attempt(s): ${err}`);
      return;
    }
    const base = o.baseDelayMs ?? 500;
    const delay = Math.min(base * 2 ** (p.attempts - 1), o.maxDelayMs ?? 30_000) * (0.5 + random() / 2);
    await o.store.paymentFailed(p.requestId, err, new Date(Date.now() + delay).toISOString());
    pass.retried++;
  }
}

/** Works until nothing is left pending (sent or dead), or forever with `untilIdle` false. */
export async function runWorker(o: WorkerOptions & { untilIdle?: boolean; pollMs?: number }): Promise<Pass> {
  const total: Pass = { claimed: 0, sent: 0, retried: 0, dead: 0 };
  for (;;) {
    const pass = await workOnce(o);
    for (const k of Object.keys(total) as (keyof Pass)[]) total[k] += pass[k];
    if (pass.claimed === 0) {
      if (o.untilIdle && !(await o.store.payments()).some((p) => p.status === "pending")) return total;
      await new Promise((r) => setTimeout(r, o.pollMs ?? 200));
    }
  }
}

export interface ProviderRecord {
  id: string;
  key: string;
  orderId: number;
  amount: number;
  reference: string;
}

export interface Reconciliation {
  ledger: number;
  atProvider: number;
  sent: number;
  pending: number;
  dead: number;
  /** At the provider, but the outbox has not marked it yet (a worker died in between): not a mismatch. */
  sentNotMarked: string[];
  mismatches: {
    /** Marked sent, but the provider has no such refund. */
    missingAtProvider: string[];
    /** The provider has a refund the ledger does not. */
    unknownAtProvider: string[];
    amountDiffers: string[];
    /** More than one provider refund for one ledger refund. */
    duplicatedAtProvider: string[];
    /** A ledger refund with no outbox row: it would never be paid. */
    neverQueued: string[];
  };
}

/** Compares the ledger and the outbox with what the provider recorded. */
export async function reconcile(store: Store, provider: ProviderRecord[]): Promise<Reconciliation> {
  const [ledger, outbox] = await Promise.all([store.refunds(), store.payments()]);
  const byRef = new Map<string, ProviderRecord[]>();
  for (const r of provider) byRef.set(r.reference, [...(byRef.get(r.reference) ?? []), r]);
  const outboxById = new Map(outbox.map((p) => [p.requestId, p]));
  const ledgerIds = new Set(ledger.map((r) => r.requestId));
  const m: Reconciliation["mismatches"] = { missingAtProvider: [], unknownAtProvider: [], amountDiffers: [], duplicatedAtProvider: [], neverQueued: [] };
  const sentNotMarked: string[] = [];
  for (const r of ledger) {
    const p = outboxById.get(r.requestId);
    const there = byRef.get(r.requestId) ?? [];
    if (!p) m.neverQueued.push(r.requestId);
    if (there.length > 1) m.duplicatedAtProvider.push(r.requestId);
    if (there.some((x) => Math.abs(x.amount - r.amount) > 1e-9 || x.orderId !== r.orderId)) m.amountDiffers.push(r.requestId);
    if (p?.status === "sent" && there.length === 0) m.missingAtProvider.push(r.requestId);
    if (p && p.status !== "sent" && there.length > 0) sentNotMarked.push(r.requestId);
  }
  for (const ref of byRef.keys()) if (!ledgerIds.has(ref)) m.unknownAtProvider.push(ref);
  return {
    ledger: ledger.length,
    atProvider: provider.length,
    sent: outbox.filter((p) => p.status === "sent").length,
    pending: outbox.filter((p) => p.status === "pending").length,
    dead: outbox.filter((p) => p.status === "dead").length,
    sentNotMarked,
    mismatches: m,
  };
}

export function mismatchCount(r: Reconciliation): number {
  return Object.values(r.mismatches).reduce((n, xs) => n + xs.length, 0);
}

export async function fetchProviderRefunds(providerUrl: string): Promise<ProviderRecord[]> {
  const res = await fetch(new URL("/refunds", providerUrl));
  if (!res.ok) throw new Error(`provider: ${res.status}`);
  return (await res.json()) as ProviderRecord[];
}
