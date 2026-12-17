/**
 * A fake payment provider for testing the outbox (ADR 0012). Like a real one, it de-duplicates on
 * the Idempotency-Key header: a repeated key with the same body returns the first result and moves
 * no money again; a repeated key with a different body is refused (409).
 *
 * It can misbehave on purpose, with a seeded random choice per call:
 *   - failBefore: 500 before anything is recorded;
 *   - failAfter: records the refund, then answers 500 (the caller cannot tell it happened);
 *   - slow: records the refund, then answers after `slowMs` (past the caller's timeout).
 *
 *   POST /refunds   {order_id, amount, reference}  with Idempotency-Key
 *   GET  /refunds   every refund recorded, with how many calls carried its key
 */
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

export interface FakeProviderOptions {
  failBefore?: number;
  failAfter?: number;
  slow?: number;
  slowMs?: number;
  seed?: number;
  /** A provider without idempotency: every call is a new refund. For the control test only. */
  ignoreKey?: boolean;
}

export interface ProviderRefund {
  id: string;
  key: string;
  orderId: number;
  amount: number;
  reference: string;
  /** Calls that carried this key, the first included. */
  deliveries: number;
}

export interface FakeProvider {
  url: string;
  refunds(): ProviderRefund[];
  calls: { total: number; failedBefore: number; failedAfter: number; slow: number; replayed: number; conflicts: number };
  close(): Promise<void>;
}

/** Mulberry32: small, seeded, good enough to pick faults reproducibly. */
function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function startFakeProvider(o: FakeProviderOptions = {}, port = 0, host = "127.0.0.1"): Promise<FakeProvider> {
  const random = rng(o.seed ?? 1);
  const byKey = new Map<string, ProviderRefund & { body: string }>();
  const calls = { total: 0, failedBefore: 0, failedAfter: 0, slow: 0, replayed: 0, conflicts: 0 };
  let seq = 0;

  const server: Server = createServer((req, res) => {
    const send = (status: number, body: unknown) => {
      if (res.writableEnded || res.destroyed) return;
      res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
    };
    if (req.method === "GET" && req.url === "/refunds") {
      return send(200, [...byKey.values()].map(({ body: _b, ...r }) => r));

    }
    if (req.method !== "POST" || req.url !== "/refunds") return send(404, { error: "not found" });
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      calls.total++;
      const sent = req.headers["idempotency-key"];
      const key = o.ignoreKey && typeof sent === "string" ? `${sent}#${calls.total}` : sent;
      if (typeof key !== "string" || !key) return send(400, { error: "Idempotency-Key required" });
      let body: { order_id: number; amount: number; reference: string };
      try {
        body = JSON.parse(raw);
      } catch {
        return send(400, { error: "bad json" });
      }
      const canonical = JSON.stringify([body.order_id, body.amount, body.reference]);
      const r = random();
      const failBefore = o.failBefore ?? 0;
      const failAfter = failBefore + (o.failAfter ?? 0);
      const slow = failAfter + (o.slow ?? 0);
      if (r < failBefore) {
        calls.failedBefore++;
        return send(500, { error: "provider unavailable" });
      }
      // Check and record in one synchronous step: concurrent calls with one key cannot both record.
      const existing = byKey.get(key);
      if (existing) {
        existing.deliveries++;
        if (existing.body !== canonical) {
          calls.conflicts++;
          return send(409, { error: "idempotency key reused with a different request" });
        }
        calls.replayed++;
      } else {
        byKey.set(key, { id: `pay_${++seq}`, key, orderId: body.order_id, amount: body.amount, reference: body.reference, deliveries: 1, body: canonical });
      }
      const rec = byKey.get(key)!;
      const answer = { id: rec.id, replayed: !!existing };
      if (r < failAfter) {
        calls.failedAfter++;
        return send(500, { error: "internal error after processing" });
      }
      if (r < slow) {
        calls.slow++;
        setTimeout(() => send(existing ? 200 : 201, answer), o.slowMs ?? 2000);
        return;
      }
      send(existing ? 200 : 201, answer);
    });
  });

  return new Promise((resolve) => {
    server.listen(port, host, () => {
      const { port: p } = server.address() as AddressInfo;
      resolve({
        url: `http://${host}:${p}`,
        refunds: () => [...byKey.values()].map(({ body: _b, ...r }) => r),
        calls,
        close: () =>
          new Promise<void>((r) => {
            server.closeAllConnections();
            server.close(() => r());
          }),
      });
    });
  });
}
