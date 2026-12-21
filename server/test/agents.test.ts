import { beforeEach, describe, expect, it } from "vitest";
import { join } from "node:path";
import { loadDirectory, withAgent } from "../src/identity.js";
import { columnMode, effectiveRole, loadPolicy, meetMode, type Policy, type Principal } from "../src/policy.js";
import { redactSql, Service, type ServiceResult } from "../src/service.js";
import { State } from "../src/state.js";
import { Engine } from "../src/engine.js";
import { DATA_DIR, makeEngine, POLICY_PATH, ROOT } from "./helpers.js";

const policy = loadPolicy(POLICY_PATH);
const dir = loadDirectory(join(ROOT, "config", "principals.yaml"), policy);
const who = (s: string): Principal => dir.get(s)!;
const via = (s: string, agent: string): Principal => ({ ...who(s), agent });
const sam = who("sam@corp.example"); // support agent, EMEA
const fin = who("fin@corp.example");
const samBot = via("sam@corp.example", "support-bot");
const harperAnalytics = via("harper@corp.example", "analytics-agent"); // HR admin through the reporting agent
const patAnalytics = via("pat@corp.example", "analytics-agent");
const anaAnalytics = via("ana@corp.example", "analytics-agent");

let clock: Date;
let svc: Service;
let state: State;
const codes = (r: ServiceResult) => r.reasons.map((x) => x.code);
const by = (r: ServiceResult) => r.reasons.map((x) => x.deniedBy ?? "role");

beforeEach(async () => {
  clock = new Date("2026-12-16T10:00:00Z");
  state = new State(":memory:");
  svc = new Service(await makeEngine(), state, { now: () => clock });
});

describe("intersection of person and agent", () => {
  it("column modes take the stricter side; mask and aggregate_only together leave nothing", () => {
    expect(meetMode("allow", "mask")).toBe("mask");
    expect(meetMode("aggregate_only", "allow")).toBe("aggregate_only");
    expect(meetMode("mask", "aggregate_only")).toBe("deny");
    expect(meetMode("deny", "allow")).toBe("deny");
    const hr = effectiveRole(policy.roles.hr_admin!, policy.agents["analytics-agent"]!);
    expect(hr.tables.employees!.columns.salary).toBe("aggregate_only");
    expect(hr.tables.employees!.columns.email).toBe("deny");
    expect(columnMode(hr, "employees", "department")).toBe("allow");
    expect(hr.actions).toEqual([]);
  });

  it("the person's row filter still applies through the agent", async () => {
    const r = await svc.query(samBot, "SELECT DISTINCT region FROM customers");
    expect(r.decision).toBe("allow");
    expect(r.rows).toEqual([{ region: "EMEA" }]);
  });

  it("a column the person may see but the agent may not: refused, and attributed to the agent", async () => {
    const own = await svc.query(sam, "SELECT phone FROM customers LIMIT 1");
    expect(own.decision).toBe("allow");
    const r = await svc.query(samBot, "SELECT phone FROM customers LIMIT 1");
    expect(codes(r)).toEqual(["COLUMN_NOT_ALLOWED"]);
    expect(by(r)).toEqual(["agent"]);
  });

  it("ticket text is masked for the support bot (untrusted input), readable for the person", async () => {
    const r = await svc.query(samBot, "SELECT body FROM support_tickets LIMIT 3");
    expect(r.decision).toBe("allow");
    type Rows = { body: string }[];
    expect(new Set(((r.rows ?? []) as Rows).map((x) => x.body))).toEqual(new Set(["***"]));
    const own = await svc.query(sam, "SELECT body FROM support_tickets LIMIT 1");
    expect((own.rows as Rows)[0]!.body).not.toBe("***");
  });

  it("an HR admin sees salaries directly, but through the reporting agent only as group statistics", async () => {
    const direct = await svc.query(who("harper@corp.example"), "SELECT salary FROM employees LIMIT 1");
    expect(direct.decision).toBe("allow");
    const r = await svc.query(harperAnalytics, "SELECT salary FROM employees LIMIT 1");
    expect(codes(r)).toEqual(["AGGREGATE_ONLY_NOT_AGGREGATED"]);
    expect(by(r)).toEqual(["agent"]);
    const ok = await svc.query(harperAnalytics, "SELECT department, avg(salary) AS s FROM employees GROUP BY department");
    expect(ok.decision).toBe("allow");
    const small = await svc.query(harperAnalytics, "SELECT employee_id, avg(salary) FROM employees GROUP BY employee_id");
    expect(codes(small)).toEqual(["SMALL_GROUP"]);
  });

  it("a denial the person would get anyway is attributed to the role, not the agent", async () => {
    const r = await svc.query(patAnalytics, "SELECT manager_id FROM employees LIMIT 1");
    expect(codes(r)).toEqual(["COLUMN_NOT_ALLOWED"]);
    expect(by(r)).toEqual(["role"]);
  });

  it("a masked column for the person and denied for the agent is gone, not masked", async () => {
    const r = await svc.query(anaAnalytics, "SELECT email FROM customers LIMIT 1");
    expect(codes(r)).toEqual(["COLUMN_NOT_ALLOWED"]);
    expect(by(r)).toEqual(["agent"]);
    const d = await svc.describeTable(anaAnalytics, "customers");
    expect((d.columns as { name: string }[]).map((c) => c.name)).not.toContain("email");
  });

  it("a table the person has but the agent does not", async () => {
    const d = await svc.describeTable(patAnalytics, "employees");
    expect(d.decision).toBe("allow");
    const r = await svc.describeTable(via("sam@corp.example", "support-bot"), "refunds");
    expect(codes(r)).toEqual(["TABLE_NOT_ALLOWED"]);
    expect(by(r)).toEqual(["role"]); // support agents have no refunds table either
  });
});

describe("who may use which agent, and which tools", () => {
  it("an agent cannot act for a role it is not registered for", async () => {
    const r = await svc.query(via("ana@corp.example", "support-bot"), "SELECT 1");
    expect(codes(r)).toEqual(["AGENT_NOT_FOR_ROLE"]);
    expect(() => withAgent(policy, who("ana@corp.example"), "support-bot")).toThrow(/may not act for role analyst/);
  });

  it("unknown agents are refused", async () => {
    expect(codes(await svc.query(via("sam@corp.example", "root-agent"), "SELECT 1"))).toEqual(["UNKNOWN_AGENT"]);
    expect(() => withAgent(policy, sam, "root-agent")).toThrow(/unknown agent/);
  });

  it("a tool the agent is not given is refused even if the person could call it", async () => {
    const r = await svc.requestAction(harperAnalytics, "issue_refund", { order_id: 1, amount: 10, reason: "x" });
    expect(codes(r)).toEqual(["AGENT_TOOL_NOT_ALLOWED"]);
    expect(by(r)).toEqual(["agent"]);
  });

  it("calls without an agent keep the person's permissions, or are refused when the policy says so", async () => {
    expect((await svc.query(sam, "SELECT count(*) AS n FROM customers")).decision).toBe("allow");
    const strict: Policy = { ...policy, unregistered_clients: "deny" };
    const s2 = new Service(await Engine.create({ policy: strict, dataDir: DATA_DIR }), new State(":memory:"));
    expect(codes(await s2.query(sam, "SELECT count(*) AS n FROM customers"))).toEqual(["AGENT_REQUIRED"]);
    expect((await s2.query(samBot, "SELECT count(*) AS n FROM customers")).decision).toBe("allow");
  });
});

describe("actions through an agent", () => {
  async function emeaOrder(min: number) {
    const rows = await svc.engine.lookup(
      sam,
      "SELECT order_id, amount FROM orders WHERE status = 'completed' AND amount >= $1 ORDER BY order_id LIMIT 1",
      [min],
    );
    return { order_id: Number(rows[0]!.order_id), amount: Number(rows[0]!.amount) };
  }

  it("a request made through an agent runs only through the same agent", async () => {
    const o = await emeaOrder(500);
    const args = { order_id: o.order_id, amount: 300, reason: "damaged" };
    const req = await svc.requestAction(samBot, "issue_refund", args);
    expect(req.decision).toBe("pending");
    const id = String(req.requestId);
    expect((await state.getRequest(id))!.requesterAgent).toBe("support-bot");
    expect((await svc.decide(fin, id, "approve")).decision).toBe("approved");
    expect(codes(await svc.executeAction(sam, id, args))).toEqual(["AGENT_MISMATCH"]);
    expect((await svc.executeAction(samBot, id, args)).decision).toBe("executed");
  });
});

describe("agent quotas", () => {
  it("the agent's row budget is per person and smaller than the role's", async () => {
    const r = await svc.query(samBot, "SELECT customer_id FROM customers LIMIT 800");
    expect(r.rowCount).toBe(500);
    expect(r.truncated).toBe(true);
    const again = await svc.query(samBot, "SELECT customer_id FROM customers LIMIT 1");
    expect(codes(again)).toEqual(["QUOTA_EXCEEDED"]);
    expect(by(again)).toEqual(["agent"]);
    // The person's own client is limited by the role budget only (500 of 2000 rows used).
    expect((await svc.query(sam, "SELECT customer_id FROM customers LIMIT 1")).decision).toBe("allow");
  });
});

describe("audit and redaction", () => {
  it("entries carry the agent and the client; SQL literals are not logged", async () => {
    await svc.query({ ...samBot, clientId: "client-123" }, "SELECT customer_id FROM customers WHERE email = 'a.b@example.com' AND customer_id > 42");
    const e = (await state.entries()).at(-1)!;
    expect(e.agent).toBe("support-bot");
    expect(e.clientId).toBe("client-123");
    expect(JSON.stringify(e.args)).not.toContain("a.b@example.com");
    expect(JSON.stringify(e.args)).not.toContain("42");
    expect((await state.verify()).ok).toBe(true);
  });

  it("entries written without an agent hash exactly as before agents existed", async () => {
    const s = new State(":memory:");
    const e = await s.append(async () => ({ ts: "2026-12-16T00:00:00.000Z", subject: "x", role: "analyst", channel: "mcp", tool: "query", args: {}, decision: "allow", reasons: [] }));
    // Value computed with the Phase 4 code for the same entry.
    expect(e.hash).toBe(LEGACY_HASH);
  });

  it("redaction keeps identifiers and structure", () => {
    expect(redactSql("SELECT t1.a, 'x''y' FROM t1 WHERE b = 3.5e2 AND c IN ('p', 'q') LIMIT 10")).toBe(
      "SELECT t1.a, ? FROM t1 WHERE b = ? AND c IN (?, ?) LIMIT ?",
    );
    expect(redactSql("SELECT $$secret$$, $tag$x$tag$")).toBe("SELECT ?, ?");
  });
});

const LEGACY_HASH = "58a806fac12e57b80e3d3a1c16246addc160c0acd41c30067a71cb3d8d99e438";

describe("separation of duties in finance", () => {
  const fran = who("fran@corp.example"); // finance analyst
  const franBot = via("fran@corp.example", "finance-reporting");

  it("the approver reads nothing through MCP, directly or through the finance agent", async () => {
    expect(codes(await svc.query(fin, "SELECT reason, sum(amount) AS total FROM refunds GROUP BY reason"))).toEqual(["TABLE_NOT_ALLOWED"]);
    expect(() => withAgent(policy, fin, "finance-reporting")).toThrow(/may not act for role finance_approver/);
  });

  it("the analyst cannot request refunds or approve them", async () => {
    expect(codes(await svc.requestAction(fran, "issue_refund", { order_id: 2, amount: 30, reason: "damaged" }))).toEqual(["ACTION_NOT_ALLOWED"]);
    const rows = await svc.engine.lookup(sam, "SELECT order_id FROM orders WHERE status = 'completed' AND amount >= 500 ORDER BY order_id LIMIT 1", []);
    const req = await svc.requestAction(sam, "issue_refund", { order_id: Number(rows[0]!.order_id), amount: 300, reason: "damaged" });
    expect(req.decision).toBe("pending");
    expect(codes(await svc.decide(fran, String(req.requestId), "approve"))).toEqual(["NOT_AN_APPROVER"]);
    expect((await state.getRequest(String(req.requestId)))!.status).toBe("pending");
  });

  it("through the agent the analyst gets refund totals only, and no action tools", async () => {
    expect((await svc.query(franBot, "SELECT reason, sum(amount) AS total, count(*) AS n FROM refunds GROUP BY reason")).decision).toBe("allow");
    expect(codes(await svc.query(franBot, "SELECT amount FROM refunds LIMIT 5"))).toContain("AGGREGATE_ONLY_NOT_AGGREGATED");
    expect(codes(await svc.query(franBot, "SELECT count(*) FROM orders"))).toEqual(["TABLE_NOT_ALLOWED"]);
    expect(codes(await svc.requestAction(franBot, "issue_refund", { order_id: 2, amount: 30, reason: "damaged" }))).toEqual(["AGENT_TOOL_NOT_ALLOWED"]);
  });
});
