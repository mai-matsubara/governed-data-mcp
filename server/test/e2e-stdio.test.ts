/**
 * End to end over a real MCP stdio connection: the built server, the SDK client,
 * and the approvals CLI as a separate process sharing the state file.
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { requireData, ROOT } from "./helpers.js";

const CLI = join(ROOT, "server", "dist", "src", "cli.js");
const NODE_ARGS = ["--disable-warning=ExperimentalWarning", CLI];

let client: Client;
let env: Record<string, string>;

async function call(name: string, args: Record<string, unknown> = {}) {
  const r = await client.callTool({ name, arguments: args });
  const content = r.content as { type: string; text: string }[];
  return JSON.parse(content[0]!.text);
}

beforeAll(async () => {
  requireData();
  execFileSync("npx", ["tsc", "-p", "tsconfig.build.json"], { cwd: join(ROOT, "server") });
  const dir = mkdtempSync(join(tmpdir(), "gdm-e2e-"));
  env = { ...(process.env as Record<string, string>), GDM_SUBJECT: "sam@corp.example", GDM_STATE: join(dir, "state.db") };
  client = new Client({ name: "e2e", version: "0" });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [...NODE_ARGS, "serve"], env, stderr: "ignore" }));
}, 60_000);

afterAll(async () => {
  await client?.close();
});

describe("stdio MCP server as support agent sam (EMEA)", () => {
  it("lists the six tools with honest annotations", async () => {
    const { tools } = await client.listTools();
    const byName = Object.fromEntries(tools.map((t) => [t.name, t]));
    expect(Object.keys(byName).sort()).toEqual(
      ["action_status", "describe_table", "execute_action", "list_datasets", "query", "request_action"].sort(),
    );
    expect(byName.query!.annotations?.readOnlyHint).toBe(true);
    expect(byName.execute_action!.annotations?.destructiveHint).toBe(true);
    expect(tools.map((t) => t.name)).not.toContain("approve"); // approval is not reachable through MCP
  });

  it("deny, row filter, then refund through the approvals CLI", async () => {
    const denied = await call("query", { sql: "SELECT full_name, salary FROM employees" });
    expect(denied.decision).toBe("deny");
    expect(denied.reasons[0].code).toBe("TABLE_NOT_ALLOWED");

    const regions = await call("query", { sql: "SELECT DISTINCT region FROM customers" });
    expect(regions.rows).toEqual([{ region: "EMEA" }]);

    const order = (await call("query", { sql: "SELECT order_id FROM orders WHERE status = 'completed' AND amount > 400 ORDER BY order_id LIMIT 1" })).rows[0];
    const args = { order_id: order.order_id, amount: 250, reason: "arrived damaged" };
    const req = await call("request_action", { action: "issue_refund", args });
    expect(req.decision).toBe("pending");

    const pending = execFileSync(process.execPath, [...NODE_ARGS, "approvals"], { env }).toString();
    expect(pending).toContain(req.requestId);
    execFileSync(process.execPath, [...NODE_ARGS, "approve", req.requestId, "--as", "fin@corp.example"], { env });

    expect((await call("action_status", { request_id: req.requestId })).request.status).toBe("approved");
    expect((await call("execute_action", { request_id: req.requestId, args: { ...args, amount: 400 } })).reasons[0].code).toBe("ARGS_MISMATCH");
    expect((await call("execute_action", { request_id: req.requestId, args })).decision).toBe("executed");

    const verify = execFileSync(process.execPath, [...NODE_ARGS, "audit", "verify"], { env }).toString();
    expect(verify).toMatch(/intact: \d+ entries/);
  }, 30_000);
});
