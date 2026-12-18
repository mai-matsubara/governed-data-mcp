/**
 * The outbox and the payment worker (ADR 0012): a refund's transaction only queues the payment;
 * workers send it with the request id as the idempotency key; a fake provider fails, times out,
 * receives duplicates, and workers die between "the provider accepted it" and "marked sent".
 * Afterwards each refund must exist once at the provider, and reconciliation must find no difference.
 */
import { execFile } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { startFakeProvider, type FakeProvider } from "../src/fakepay.js";
import { loadDirectory } from "../src/identity.js";
import { mismatchCount, reconcile, runWorker, workOnce } from "../src/payments.js";
import { PostgresStore, readStateUrl } from "../src/pgstate.js";
import { loadPolicy, type Principal } from "../src/policy.js";
import { Service } from "../src/service.js";
import { State } from "../src/state.js";
import type { Store } from "../src/store.js";
import { makeEngine, POLICY_PATH, ROOT } from "./helpers.js";
import { buildServer } from "./fleet.js";
import { breakAudit, dispose, makeStore, pgStateAvailable, STATE_FILE, storeKinds } from "./stores.js";

const dir = loadDirectory(join(ROOT, "config", "principals.yaml"), loadPolicy(POLICY_PATH));
const sam = dir.get("sam@corp.example")! as Principal;
const fin = dir.get("fin@corp.example")! as Principal;
const CLI = join(ROOT, "server", "dist", "src", "cli.js");

let provider: FakeProvider | undefined;
afterEach(async () => {
  await provider?.close();
  provider = undefined;
});

/** `n` approved and executed refunds of 20, each on its own order, over as many days as the daily limit needs. */
async function executedRefunds(store: Store, n: number): Promise<string[]> {
  let clock = new Date("2026-12-01T10:00:00Z"); // in the past: queued payments are due at once
  const svc = new Service(await makeEngine(), store, { now: () => clock });
  const orders = await svc.engine.lookup(sam, "SELECT order_id FROM orders WHERE status = 'completed' AND amount >= 100 ORDER BY order_id LIMIT $1", [n]);
  const ids: string[] = [];
  for (const [i, o] of orders.entries()) {
    if (i > 0 && i % 15 === 0) clock = new Date(clock.getTime() + 24 * 3600_000);
    const args = { order_id: Number(o.order_id), amount: 60, reason: `r${i}` };
    const r = await svc.requestAction(sam, "issue_refund", args);
    await svc.decide(fin, String(r.requestId), "approve");
    const x = await svc.executeAction(sam, String(r.requestId), args);
    expect(x).toMatchObject({ decision: "executed", payment: "queued" });
    ids.push(String(r.requestId));
  }
  return ids;
}

describe.each(storeKinds)("%s outbox", (kind) => {
  let store: Store;
  afterEach(async () => dispose(store));

  it("executing a refund queues its payment in the same transaction; nothing is queued if the audit write fails", async () => {
    store = makeStore(kind);
    const svc = new Service(await makeEngine(), store, { now: () => new Date("2026-12-16T10:00:00Z") });
    const o = (await svc.engine.lookup(sam, "SELECT order_id FROM orders WHERE status = 'completed' AND amount >= 100 ORDER BY order_id LIMIT 1", []))[0]!;
    const args = { order_id: Number(o.order_id), amount: 60, reason: "late" };
    const id = String((await svc.requestAction(sam, "issue_refund", args)).requestId);
    await svc.decide(fin, id, "approve");
    const restore = await breakAudit(store);
    await expect(svc.executeAction(sam, id, args)).rejects.toThrow(/disk full/);
    await restore();
    expect(await store.payments()).toEqual([]);
    await svc.executeAction(sam, id, args);
    expect((await store.payments()).map((p) => [p.requestId, p.status, p.amount])).toEqual([[id, "pending", 60]]);
  });

  it("action_status tells where the money is: queued, then sent or dead", async () => {
    store = makeStore(kind);
    const svc = new Service(await makeEngine(), store, { now: () => new Date("2026-12-01T10:00:00Z") });
    const [a, b] = await executedRefunds(store, 2);
    const status = async (id: string) => (await svc.actionStatus(sam, id)).request as Record<string, unknown>;
    expect(await status(a!)).toMatchObject({ status: "executed", payment: "queued" });
    // A request not yet executed has no payment.
    const o = (await svc.engine.lookup(sam, "SELECT order_id FROM orders WHERE status = 'completed' AND amount >= 100 ORDER BY order_id DESC LIMIT 1", []))[0]!;
    const pending = await svc.requestAction(sam, "issue_refund", { order_id: Number(o.order_id), amount: 60, reason: "x" });
    expect(await status(String(pending.requestId))).toMatchObject({ status: "pending" });
    expect(await status(String(pending.requestId))).not.toHaveProperty("payment");

    provider = await startFakeProvider();
    await workOnce({ store, providerUrl: provider.url, batch: 1 });
    const sent = (await store.payments()).find((p) => p.status === "sent")!.requestId;
    const other = sent === a ? b! : a!;
    expect(await status(sent)).toMatchObject({ payment: "sent", paymentSentAt: expect.any(String) });
    await provider.close();
    provider = await startFakeProvider({ failBefore: 1 });
    await runWorker({ store, providerUrl: provider.url, untilIdle: true, maxAttempts: 1, pollMs: 10 });
    expect(await status(other)).toMatchObject({ payment: "dead" });
    expect(await status(other)).not.toHaveProperty("paymentError");
  });

  it("a payment the provider keeps failing goes dead, is not at the provider, and can be requeued", async () => {
    store = makeStore(kind);
    const [id] = await executedRefunds(store, 1);
    provider = await startFakeProvider({ failBefore: 1 });
    const pass = await runWorker({ store, providerUrl: provider.url, untilIdle: true, maxAttempts: 3, baseDelayMs: 5, pollMs: 10 });
    expect(pass).toMatchObject({ sent: 0, dead: 1 });
    const r = await reconcile(store, provider.refunds());
    expect({ dead: r.dead, atProvider: r.atProvider, mismatches: mismatchCount(r) }).toEqual({ dead: 1, atProvider: 0, mismatches: 0 });
    expect(await store.requeuePayment(id!, new Date().toISOString())).toBe(true);
    await provider.close();
    provider = await startFakeProvider();
    await workOnce({ store, providerUrl: provider.url });
    expect((await store.payments())[0]!.status).toBe("sent");
  });

  it("a key the provider already holds with a different body is not retried", async () => {
    store = makeStore(kind);
    const [id] = await executedRefunds(store, 1);
    provider = await startFakeProvider();
    await fetch(`${provider.url}/refunds`, {
      method: "POST",
      headers: { "content-type": "application/json", "idempotency-key": id! },
      body: JSON.stringify({ order_id: 1, amount: 999, reference: id }),
    });
    const pass = await workOnce({ store, providerUrl: provider.url });
    expect(pass).toMatchObject({ dead: 1 });
    const r = await reconcile(store, provider.refunds());
    expect(r.mismatches.amountDiffers).toEqual([id]); // reconciliation shows it
  });
});

/**
 * Faults at once: the provider fails before or after recording, or answers past the worker's
 * timeout; workers send some payments twice at once; workers exit right after the provider accepted
 * a payment, before marking it sent, and are restarted. Three worker processes share the outbox.
 */
async function chaos(stateEnv: Record<string, string>, open: () => Store, n: number, ignoreKey = false) {
  const store = open();
  const ids = await executedRefunds(store, n);
  provider = await startFakeProvider({ failBefore: 0.2, failAfter: 0.15, slow: 0.15, slowMs: 800, seed: 7, ignoreKey });
  const env = { ...(process.env as Record<string, string>), ...stateEnv };
  const args = [
    "--disable-warning=ExperimentalWarning", CLI, "payments-worker", "--provider", provider.url, "--until-idle",
    "--timeout-ms", "300", "--lease-ms", "1500", "--base-delay-ms", "50", "--max-attempts", "30", "--batch", "5",
    "--duplicate", "0.3", "--crash-after-send", "0.1",
  ];
  let crashes = 0;
  const worker = (): Promise<void> =>
    new Promise((resolve, reject) => {
      execFile(process.execPath, args, { env }, (err) => {
        if (!err) return resolve();
        if ((err as { code?: number }).code === 70) {
          crashes++;
          return resolve(worker()); // a supervisor restarts it
        }
        reject(err);
      });
    });
  await Promise.all([worker(), worker(), worker()]);
  const r = await reconcile(store, provider.refunds());
  const outbox = await store.payments();
  const result = {
    refunds: n,
    atProvider: r.atProvider,
    sent: r.sent,
    dead: r.dead,
    mismatches: mismatchCount(r),
    providerCalls: provider.calls.total,
    replayedByKey: provider.calls.replayed,
    failedBefore: provider.calls.failedBefore,
    failedAfterRecording: provider.calls.failedAfter,
    answeredLate: provider.calls.slow,
    workerCrashes: crashes,
    maxAttempts: Math.max(...outbox.map((p) => p.attempts)),
    maxDeliveriesOfOneKey: Math.max(...provider.refunds().map((x) => x.deliveries)),
  };
  console.log(`payments chaos (${stateEnv.GDM_STATE_STORE ?? "sqlite"}${ignoreKey ? ", provider ignores the key" : ""}): ${JSON.stringify(result)}`);
  if (ignoreKey) {
    await store.close();
    return { result, r };
  }
  expect(new Set(provider.refunds().map((x) => x.reference))).toEqual(new Set(ids));
  expect(result).toMatchObject({ atProvider: n, sent: n, dead: 0, mismatches: 0 });
  await (store instanceof PostgresStore ? dispose(store) : store.close());
  return { result, r };
}

describe("payments under faults, three worker processes", () => {
  beforeAll(() => buildServer(), 60_000);

  it("SQLite file: each refund reaches the provider once, reconciliation finds no difference", async () => {
    const file = join(mkdtempSync(join(tmpdir(), "gdm-pay-")), "state.db");
    await chaos({ GDM_STATE: file }, () => new State(file), 40);
  }, 120_000);

  it("control: a provider that ignores the key ends with duplicate refunds, and reconciliation reports them", async () => {
    const file = join(mkdtempSync(join(tmpdir(), "gdm-pay-")), "state.db");
    const { result, r } = await chaos({ GDM_STATE: file }, () => new State(file), 40, true);
    expect(result.atProvider).toBeGreaterThan(40);
    expect(r.mismatches.duplicatedAtProvider.length).toBeGreaterThan(0);
  }, 120_000);

  it.runIf(pgStateAvailable)("shared Postgres: the same", async () => {
    const schema = `gdm_t_pay_${Date.now().toString(36)}`;
    await chaos({ GDM_STATE_STORE: "postgres", GDM_STATE_SCHEMA: schema }, () => new PostgresStore(readStateUrl(STATE_FILE), schema), 40);
  }, 120_000);
});
