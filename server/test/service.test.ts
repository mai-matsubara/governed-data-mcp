import { beforeEach, describe, expect, it } from "vitest";
import { join } from "node:path";
import { loadDirectory } from "../src/identity.js";
import { loadPolicy, type Principal } from "../src/policy.js";
import { Service, type ServiceResult } from "../src/service.js";
import { State } from "../src/state.js";
import { makeEngine, POLICY_PATH, ROOT } from "./helpers.js";

const dir = loadDirectory(join(ROOT, "config", "principals.yaml"), loadPolicy(POLICY_PATH));
const who = (s: string): Principal => dir.get(s)!;
const sam = who("sam@corp.example"); // support agent, EMEA
const sky = who("sky@corp.example"); // support agent, NA-West
const fin = who("fin@corp.example"); // approver
const ana = who("ana@corp.example"); // analyst
const cory = who("cory@vendor.example"); // contractor

let clock: Date;
let svc: Service;
let state: State;
const codes = (r: ServiceResult) => r.reasons.map((x) => x.code);

async function emeaOrder(min: number): Promise<{ order_id: number; amount: number }> {
  const rows = await svc.engine.lookup(
    sam,
    "SELECT order_id, amount FROM orders WHERE status = 'completed' AND amount >= $1 ORDER BY order_id LIMIT 1",
    [min],
  );
  return { order_id: Number(rows[0]!.order_id), amount: Number(rows[0]!.amount) };
}

beforeEach(async () => {
  clock = new Date("2026-12-16T10:00:00Z");
  state = new State(":memory:");
  svc = new Service(await makeEngine(), state, { now: () => clock });
});

describe("approval flow", () => {
  it("large refund: pending -> approved outside MCP -> executed once", async () => {
    const o = await emeaOrder(500);
    const args = { order_id: o.order_id, amount: 300, reason: "damaged" };
    const req = await svc.requestAction(sam, "issue_refund", args);
    expect(req.decision).toBe("pending");
    const id = String(req.requestId);

    expect(codes(await svc.executeAction(sam, id, args))).toEqual(["NOT_APPROVED"]);
    expect((await svc.decide(fin, id, "approve")).decision).toBe("approved");
    expect((await svc.executeAction(sam, id, args)).decision).toBe("executed");
    expect(codes(await svc.executeAction(sam, id, args))).toEqual(["ALREADY_EXECUTED"]); // replay
  });

  it("arguments cannot be changed after approval", async () => {
    const o = await emeaOrder(500);
    const args = { order_id: o.order_id, amount: 100, reason: "late" };
    const id = String((await svc.requestAction(sam, "issue_refund", args)).requestId);
    await svc.decide(fin, id, "approve");
    expect(codes(await svc.executeAction(sam, id, { ...args, amount: 450 }))).toEqual(["ARGS_MISMATCH"]);
    expect(codes(await svc.executeAction(sam, id, { ...args, order_id: o.order_id + 1 }))).toEqual(["ARGS_MISMATCH"]);
  });

  it("requesters cannot approve their own request; non-approvers cannot approve", async () => {
    const o = await emeaOrder(500);
    const id = String((await svc.requestAction(sam, "issue_refund", { order_id: o.order_id, amount: 200, reason: "x" })).requestId);
    expect(codes(await svc.decide(sam, id, "approve"))).toEqual(["NOT_AN_APPROVER"]);
    expect(codes(await svc.decide(ana, id, "approve"))).toEqual(["NOT_AN_APPROVER"]);
  });

  it("an approver who is also the requester is refused", async () => {
    // Give the approver the requester's identity: same subject, approver role.
    const o = await emeaOrder(500);
    const id = String((await svc.requestAction(sam, "issue_refund", { order_id: o.order_id, amount: 200, reason: "x" })).requestId);
    expect(codes(await svc.decide({ ...fin, subject: sam.subject }, id, "approve"))).toEqual(["SELF_APPROVAL"]);
  });

  it("only the requester can execute an approved request", async () => {
    const o = await emeaOrder(500);
    const args = { order_id: o.order_id, amount: 200, reason: "x" };
    const id = String((await svc.requestAction(sam, "issue_refund", args)).requestId);
    await svc.decide(fin, id, "approve");
    expect(codes(await svc.executeAction(sky, id, args))).toEqual(["NOT_REQUESTER"]);
  });

  it("approvals expire", async () => {
    const o = await emeaOrder(500);
    const args = { order_id: o.order_id, amount: 200, reason: "x" };
    const id = String((await svc.requestAction(sam, "issue_refund", args)).requestId);
    await svc.decide(fin, id, "approve");
    clock = new Date(clock.getTime() + 25 * 3600_000);
    expect(codes(await svc.executeAction(sam, id, args))).toEqual(["EXPIRED"]);
  });

  it("rejected requests cannot run", async () => {
    const o = await emeaOrder(500);
    const args = { order_id: o.order_id, amount: 200, reason: "x" };
    const id = String((await svc.requestAction(sam, "issue_refund", args)).requestId);
    await svc.decide(fin, id, "reject");
    expect(codes(await svc.executeAction(sam, id, args))).toEqual(["REJECTED"]);
    expect(codes(await svc.decide(fin, id, "approve"))).toEqual(["NOT_PENDING"]);
  });
});

describe("what can be requested", () => {
  it("small refunds are auto-approved, but splitting stops at the daily total", async () => {
    const o = await emeaOrder(400);
    const decisions: string[] = [];
    for (let i = 0; i < 5; i++) {
      decisions.push((await svc.requestAction(sam, "issue_refund", { order_id: o.order_id, amount: 45, reason: `part ${i}` })).decision);
    }
    // 45 + 45 + 45 = 135 <= 150; the 4th would reach 180.
    expect(decisions).toEqual(["approved", "approved", "approved", "pending", "pending"]);
  });

  it("orders outside the agent's region are invisible", async () => {
    const o = await emeaOrder(100);
    const r = await svc.requestAction(sky, "issue_refund", { order_id: o.order_id, amount: 10, reason: "x" });
    expect(codes(r)).toEqual(["ORDER_NOT_VISIBLE"]);
  });

  it("refunds cannot exceed what is left on the order", async () => {
    const o = await emeaOrder(100);
    expect(codes(await svc.requestAction(sam, "issue_refund", { order_id: o.order_id, amount: o.amount + 1, reason: "x" }))).toEqual([
      "AMOUNT_EXCEEDS_ORDER",
    ]);
  });

  it("roles without the action, unknown actions and bad arguments are refused", async () => {
    const o = await emeaOrder(100);
    expect(codes(await svc.requestAction(ana, "issue_refund", { order_id: o.order_id, amount: 10, reason: "x" }))).toEqual(["ACTION_NOT_ALLOWED"]);
    expect(codes(await svc.requestAction(sam, "delete_customer", {}))).toEqual(["UNKNOWN_ACTION"]);
    expect(codes(await svc.requestAction(sam, "issue_refund", { order_id: "1", amount: 10, reason: "x" }))).toEqual(["INVALID_ARGUMENTS"]);
    expect(codes(await svc.requestAction(sam, "issue_refund", { order_id: o.order_id, amount: 10, reason: "x", approved_by: "fin" }))).toEqual([
      "INVALID_ARGUMENTS",
    ]);
  });

  it("per-day request count limit", async () => {
    const o = await emeaOrder(500);
    let last: ServiceResult | undefined;
    for (let i = 0; i < 21; i++) last = await svc.requestAction(sam, "issue_refund", { order_id: o.order_id, amount: 60, reason: `r${i}` });
    expect(codes(last!)).toEqual(["DAILY_LIMIT"]);
  });
});

describe("quotas", () => {
  it("daily query count", async () => {
    for (let i = 0; i < 50; i++) await svc.query(cory, "SELECT 1");
    expect(codes(await svc.query(cory, "SELECT 1"))).toEqual(["QUOTA_EXCEEDED"]);
    clock = new Date("2026-12-17T00:00:01Z");
    expect((await svc.query(cory, "SELECT 1")).decision).toBe("allow");
  });

  it("daily row budget cuts the result, then refuses", async () => {
    const r1 = await svc.query(cory, "SELECT order_id FROM orders LIMIT 400");
    expect(r1.rowCount).toBe(400);
    const r2 = await svc.query(cory, "SELECT order_id FROM orders LIMIT 400");
    expect(r2.rowCount).toBe(100);
    expect(r2.truncated).toBe(true);
    expect(codes(await svc.query(cory, "SELECT order_id FROM orders LIMIT 1"))).toEqual(["QUOTA_EXCEEDED"]);
  });
});

describe("audit log", () => {
  it("every call is one entry, including denials and approvals", async () => {
    await svc.listDatasets(ana);
    await svc.query(ana, "SELECT salary FROM employees");
    await svc.query(ana, "SELECT count(*) FROM orders");
    const o = await emeaOrder(500);
    const id = String((await svc.requestAction(sam, "issue_refund", { order_id: o.order_id, amount: 200, reason: "x" })).requestId);
    await svc.decide(fin, id, "approve");
    const e = (await state.entries());
    expect(e.map((x) => `${x.tool}:${x.decision}`)).toEqual([
      "list_datasets:allow",
      "query:deny",
      "query:allow",
      "request_action:pending",
      "approve:approved",
    ]);
    expect(e[1]!.reasons).toEqual(["TABLE_NOT_ALLOWED"]);
    expect(e[3]!.requestId).toBe(id);
    expect(e[4]!.channel).toBe("cli");
    expect((await state.verify())).toEqual({ ok: true, count: 5 });
  });

  it("editing or deleting an entry breaks the chain", async () => {
    await svc.query(ana, "SELECT 1");
    await svc.query(ana, "SELECT salary FROM employees");
    await svc.query(ana, "SELECT 2");
    state.db.prepare("UPDATE audit SET decision = 'allow' WHERE seq = 2").run();
    expect((await state.verify())).toMatchObject({ ok: false, seq: 2 });
    state.db.prepare("UPDATE audit SET decision = 'deny' WHERE seq = 2").run();
    expect((await state.verify())).toMatchObject({ ok: true });
    state.db.prepare("DELETE FROM audit WHERE seq = 2").run();
    expect((await state.verify())).toMatchObject({ ok: false, seq: 3 });
  });
});
