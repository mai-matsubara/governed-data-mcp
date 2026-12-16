#!/usr/bin/env -S node --disable-warning=ExperimentalWarning
/**
 * gdm — run the MCP server and handle approvals / audit outside of MCP.
 *
 *   gdm serve                              stdio MCP server; identity from GDM_SUBJECT
 *   gdm approvals [--all]                  list pending (or all) action requests
 *   gdm approve <request-id> --as <subj>   approve as a finance approver
 *   gdm reject  <request-id> --as <subj>
 *   gdm audit verify                       recompute the hash chain
 *   gdm audit tail [-n 20]                 last audit entries
 */
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { openRuntime, paths } from "./config.js";
import { lookupPrincipal } from "./identity.js";
import { createMcpServer } from "./mcp.js";
import { setupTelemetry, shutdownTelemetry } from "./telemetry.js";

async function main(argv: string[]): Promise<number> {
  const [cmd, ...rest] = argv;
  switch (cmd) {
    case "serve":
      return serveStdio();
    case "approvals":
      return listApprovals(rest.includes("--all"));
    case "approve":
    case "reject":
      return decide(cmd, rest);
    case "audit":
      return audit(rest);
    default:
      process.stderr.write(usage());
      return cmd ? 2 : 0;
  }
}

async function serveStdio(): Promise<number> {
  setupTelemetry();
  const { service, directory } = await openRuntime();
  const principal = lookupPrincipal(directory, process.env.GDM_SUBJECT);
  const server = createMcpServer(service, () => principal);
  await server.connect(new StdioServerTransport());
  process.stderr.write(`governed-data-mcp: serving ${principal.subject} (${principal.role}) on stdio; state ${paths.state}\n`);
  const stop = async () => {
    await shutdownTelemetry();
    process.exit(0);
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  return new Promise(() => {}); // run until the client disconnects
}

async function listApprovals(all: boolean): Promise<number> {
  const { service } = await openRuntime();
  const rows = service.state.listRequests(all ? undefined : "pending");
  if (!rows.length) {
    console.log(all ? "no requests" : "no pending requests");
    return 0;
  }
  for (const r of rows) {
    console.log(`${r.id}  ${r.status.padEnd(8)}  ${r.action}  ${JSON.stringify(r.args)}  by ${r.requester}  (expires ${r.expiresAt})`);
  }
  return 0;
}

async function decide(cmd: "approve" | "reject", rest: string[]): Promise<number> {
  const id = rest.find((x) => !x.startsWith("--"));
  const asIdx = rest.indexOf("--as");
  const subject = asIdx >= 0 ? rest[asIdx + 1] : process.env.GDM_APPROVER;
  if (!id || !subject) {
    process.stderr.write(`usage: gdm ${cmd} <request-id> --as <approver subject>\n`);
    return 2;
  }
  const { service, directory } = await openRuntime();
  const approver = lookupPrincipal(directory, subject);
  const r = await service.decide(approver, id, cmd);
  console.log(JSON.stringify(r, null, 2));
  return r.decision === "deny" ? 1 : 0;
}

async function audit(rest: string[]): Promise<number> {
  const { service } = await openRuntime();
  if (rest[0] === "verify") {
    const v = service.state.verify();
    console.log(v.ok ? `audit log intact: ${v.count} entries` : `audit log BROKEN at seq ${v.seq}: ${v.problem}`);
    return v.ok ? 0 : 1;
  }
  if (rest[0] === "tail") {
    const nIdx = rest.indexOf("-n");
    const n = nIdx >= 0 ? Number(rest[nIdx + 1]) : 20;
    for (const e of service.state.entries().slice(-n)) {
      const extra = [e.rowCount !== undefined ? `rows=${e.rowCount}` : "", e.requestId ? `req=${e.requestId}` : ""].filter(Boolean).join(" ");
      console.log(`#${e.seq} ${e.ts} ${e.subject} (${e.role}) ${e.channel}:${e.tool} -> ${e.decision} ${e.reasons.join(",")} ${extra}`.trimEnd());
    }
    return 0;
  }
  process.stderr.write("usage: gdm audit verify | gdm audit tail [-n 20]\n");
  return 2;
}

function usage(): string {
  return `gdm serve | approvals [--all] | approve <id> --as <subject> | reject <id> --as <subject> | audit verify | audit tail [-n N]\n`;
}

main(process.argv.slice(2)).then(
  (code) => {
    if (process.argv[2] !== "serve") process.exit(code);
  },
  (err) => {
    process.stderr.write(`${(err as Error).message}\n`);
    process.exit(1);
  },
);
