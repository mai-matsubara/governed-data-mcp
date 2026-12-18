/**
 * MCP tools. The principal is supplied by the transport (startup configuration for
 * stdio, a verified OAuth token for HTTP); no tool takes an identity argument.
 */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { Principal } from "./policy.js";
import type { Service, ServiceResult } from "./service.js";

export type PrincipalOf = (extra: { authInfo?: { extra?: Record<string, unknown> } }) => Principal;

const READ = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };

/**
 * @param principal when the caller is known up front (stdio, or one HTTP request): tools its agent
 * may not call are not listed at all. The service checks every call again either way.
 */
export function createMcpServer(service: Service, principalOf: PrincipalOf, principal?: Principal): McpServer {
  const agent = principal?.agent !== undefined ? service.engine.policy.agents[principal.agent] : undefined;
  const listed = (name: string) => !agent || (agent.tools as string[]).includes(name);
  const server = new McpServer(
    { name: "governed-data-mcp", version: "0.2.0" },
    {
      instructions:
        "Read-only SQL (DuckDB dialect) over a company's internal data, with the data policy enforced by the server. " +
        "Start with list_datasets and describe_table. Some columns are masked ('***') or usable only inside avg/sum/count " +
        "over groups of at least 5 people; a denied query returns reason codes that say why. " +
        "Changes such as refunds are never done directly: request_action creates a request that a person approves " +
        "outside this chat, then execute_action runs it with exactly the approved arguments.",
    },
  );

  const register: McpServer["registerTool"] = ((name: string, ...rest: unknown[]) =>
    listed(name) ? (server.registerTool as (...a: unknown[]) => unknown)(name, ...rest) : undefined) as never;

  register(
    "list_datasets",
    {
      title: "List datasets",
      description: "Tables and actions available to the current user, with row filters that apply to them.",
      inputSchema: {},
      annotations: READ,
    },
    async (extra) => text(await service.listDatasets(principalOf(extra))),
  );

  register(
    "describe_table",
    {
      title: "Describe a table",
      description: "Columns of one table with their type and access mode (allow / mask / aggregate_only).",
      inputSchema: { table: z.string().describe("table name from list_datasets") },
      annotations: READ,
    },
    async ({ table }, extra) => text(await service.describeTable(principalOf(extra), table)),
  );

  register(
    "query",
    {
      title: "Run a read-only SQL query",
      description:
        "One SELECT statement in DuckDB SQL. Denied queries return reason codes (e.g. MASKED_COLUMN_IN_FILTER, SMALL_GROUP). " +
        "Results are limited per query and per day.",
      inputSchema: { sql: z.string().describe("a single SELECT statement") },
      annotations: READ,
    },
    async ({ sql }, extra) => text(await service.query(principalOf(extra), sql)),
  );

  register(
    "request_action",
    {
      title: "Request an action that needs approval",
      description:
        "Creates a request (e.g. issue_refund with order_id, amount, reason). Nothing changes yet. Small requests may be " +
        "approved automatically; others wait for a person to approve them outside this chat.",
      inputSchema: {
        action: z.string().describe("action name from list_datasets, e.g. issue_refund"),
        args: z.record(z.string(), z.unknown()).describe("action arguments, e.g. {order_id, amount, reason}"),
        idempotency_key: z
          .string()
          .optional()
          .describe("optional; send the same key when retrying, and you get the first request back instead of a second one"),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ action, args, idempotency_key }, extra) =>
      text(await service.requestAction(principalOf(extra), action, args, idempotency_key)),
  );

  register(
    "action_status",
    {
      title: "Check a request",
      description:
        "Status of one of your requests: pending, approved, rejected, executed or expired. For an executed refund, " +
        "also where the money is: queued (recorded, not yet accepted by the payment provider), sent (accepted by " +
        "the provider) or dead (sending failed; a person has to look at it).",
      inputSchema: { request_id: z.string() },
      annotations: READ,
    },
    async ({ request_id }, extra) => text(await service.actionStatus(principalOf(extra), request_id)),
  );

  register(
    "execute_action",
    {
      title: "Execute an approved request",
      description: "Runs an approved request. The arguments must be exactly the approved ones; each request runs once.",
      inputSchema: { request_id: z.string(), args: z.record(z.string(), z.unknown()) },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    },
    async ({ request_id, args }, extra) => text(await service.executeAction(principalOf(extra), request_id, args)),
  );

  return server;
}

function text(r: ServiceResult) {
  return { content: [{ type: "text" as const, text: JSON.stringify(r, null, 2) }] };
}
