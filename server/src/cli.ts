#!/usr/bin/env -S node --disable-warning=ExperimentalWarning
/**
 * gdm — run the MCP server and handle approvals / audit outside of MCP.
 *
 *   gdm serve                              stdio MCP server; identity from GDM_SUBJECT
 *   gdm serve-http                         HTTP MCP server (:9701/mcp) + local OAuth server (:9700)
 *   gdm approvals [--all]                  list pending (or all) action requests
 *   gdm approve <request-id> --as <subj>   approve as a finance approver
 *   gdm reject  <request-id> --as <subj>
 *   gdm agent-client <agent> [--redirect-uri URI]   register an OAuth client for an agent (prints its secret once)
 *   gdm pg-setup                           load the data into Postgres and create the per-scope roles
 *   gdm pg-state-setup                     create the login for state shared by several servers
 *   gdm payments-worker --provider URL     send queued refunds to the payment provider (--once, --until-idle)
 *   gdm payments [dead | requeue <id>]     the payment outbox
 *   gdm reconcile --provider URL           compare the ledger and outbox with the provider's records
 *   gdm fake-payments [--port 9710]        a fake payment provider that can fail on purpose (testing)
 *   gdm audit verify                       recompute the hash chain
 *   gdm audit tail [-n 20]                 last audit entries
 */
import { join } from "node:path";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createOAuthMetadata } from "@modelcontextprotocol/sdk/server/auth/router.js";
import { openRuntime, openStore, paths } from "./config.js";
import { startFakeProvider } from "./fakepay.js";
import { fetchProviderRefunds, mismatchCount, reconcile, runWorker, workOnce } from "./payments.js";
import { createResourceApp } from "./http.js";
import { addAgentClient, createAuthApp, LocalAuthProvider, loadAgentClients, loadOrCreateKey } from "./oauth.js";
import { loadPolicy } from "./policy.js";
import { loadDirectory } from "./identity.js";
import { setupPostgres } from "./pg.js";
import { setupStateRole } from "./pgstate.js";
import { existsSync, readFileSync } from "node:fs";
import { lookupPrincipal, withAgent } from "./identity.js";
import { createMcpServer } from "./mcp.js";
import { setupTelemetry, shutdownTelemetry } from "./telemetry.js";

async function main(argv: string[]): Promise<number> {
  const [cmd, ...rest] = argv;
  switch (cmd) {
    case "serve":
      return serveStdio();
    case "serve-http":
      return serveHttp();
    case "approvals":
      return listApprovals(rest.includes("--all"));
    case "approve":
    case "reject":
      return decide(cmd, rest);
    case "audit":
      return audit(rest);
    case "agent-client":
      return agentClient(rest);
    case "pg-setup":
      return pgSetup();
    case "pg-state-setup":
      return pgStateSetup();
    case "payments-worker":
      return paymentsWorker(rest);
    case "payments":
      return paymentsCmd(rest);
    case "reconcile":
      return reconcileCmd(rest);
    case "fake-payments":
      return fakePayments(rest);
    default:
      process.stderr.write(usage());
      return cmd ? 2 : 0;
  }
}

async function serveStdio(): Promise<number> {
  setupTelemetry();
  const { service, directory } = await openRuntime();
  const person = lookupPrincipal(directory, process.env.GDM_SUBJECT);
  const principal = withAgent(service.engine.policy, person, process.env.GDM_AGENT);
  const server = createMcpServer(service, () => principal, principal);
  await server.connect(new StdioServerTransport());
  const via = principal.agent ? ` through agent ${principal.agent}` : "";
  process.stderr.write(`governed-data-mcp: serving ${principal.subject} (${principal.role})${via} on stdio; state ${stateWhere()}\n`);
  stopOnSignal(service);
  return new Promise(() => {}); // run until the client disconnects
}

/** Frees this server's database slots and flushes its event log before exiting (ADR 0014). */
function stopOnSignal(service: { admission: { close(): Promise<void> } | null }) {
  const stop = async () => {
    await service.admission?.close().catch(() => {});
    await shutdownTelemetry();
    process.exit(0);
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
}

async function serveHttp(): Promise<number> {
  setupTelemetry();
  const { service, directory } = await openRuntime();
  const host = process.env.GDM_HOST ?? "127.0.0.1";
  const authPort = Number(process.env.GDM_AUTH_PORT ?? 9700);
  const mcpPort = Number(process.env.GDM_HTTP_PORT ?? 9701);
  const issuer = new URL(process.env.GDM_AUTH_URL ?? `http://localhost:${authPort}`);
  const mcpUrl = new URL(process.env.GDM_MCP_URL ?? `http://localhost:${mcpPort}/mcp`);

  const authOptions = {
    issuer,
    directory,
    key: await loadOrCreateKey(paths.keys),
    defaultResource: mcpUrl,
    clientsFile: join(paths.keys, "oauth-clients.json"),
    agents: service.engine.policy.agents,
    agentClients: loadAgentClients(join(paths.keys, "agent-clients.json")),
  };
  const provider = new LocalAuthProvider(authOptions);
  createAuthApp(provider, authOptions).listen(authPort, host);
  const oauthMetadata = createOAuthMetadata({ provider, issuerUrl: issuer });
  createResourceApp(service, { mcpUrl, issuer, oauthMetadata }).listen(mcpPort, host);

  process.stderr.write(`governed-data-mcp: MCP ${mcpUrl}  (OAuth issuer ${issuer}, demo sign-in page; state ${stateWhere()})\n`);
  stopOnSignal(service);
  return new Promise(() => {});
}

async function listApprovals(all: boolean): Promise<number> {
  const { service } = await openRuntime();
  const rows = await service.state.listRequests(all ? undefined : "pending");
  if (!rows.length) {
    console.log(all ? "no requests" : "no pending requests");
    return 0;
  }
  for (const r of rows) {
    console.log(`${r.id}  ${r.status.padEnd(8)}  ${r.action}  ${JSON.stringify(r.args)}  by ${r.requester}${r.requesterAgent ? ` via ${r.requesterAgent}` : ""}  (expires ${r.expiresAt})`);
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
    const v = await service.state.verify();
    console.log(v.ok ? `audit log intact: ${v.count} entries` : `audit log BROKEN at seq ${v.seq}: ${v.problem}`);
    return v.ok ? 0 : 1;
  }
  if (rest[0] === "tail") {
    const nIdx = rest.indexOf("-n");
    const n = nIdx >= 0 ? Number(rest[nIdx + 1]) : 20;
    for (const e of (await service.state.entries()).slice(-n)) {
      const extra = [e.rowCount !== undefined ? `rows=${e.rowCount}` : "", e.requestId ? `req=${e.requestId}` : ""].filter(Boolean).join(" ");
      console.log(`#${e.seq} ${e.ts} ${e.subject} (${e.role})${e.agent ? ` via ${e.agent}` : ""} ${e.channel}:${e.tool} -> ${e.decision} ${e.reasons.join(",")} ${extra}`.trimEnd());
    }
    return 0;
  }
  process.stderr.write("usage: gdm audit verify | gdm audit tail [-n 20]\n");
  return 2;
}

async function agentClient(rest: string[]): Promise<number> {
  const agent = rest.find((x) => !x.startsWith("--"));
  const policy = loadPolicy(paths.policy);
  if (!agent || !policy.agents[agent]) {
    process.stderr.write(`usage: gdm agent-client <agent> [--redirect-uri URI]; agents: ${Object.keys(policy.agents).join(", ")}\n`);
    return 2;
  }
  const i = rest.indexOf("--redirect-uri");
  const redirect = i >= 0 ? [rest[i + 1]!] : ["http://localhost:8976/callback"];
  const c = addAgentClient(join(paths.keys, "agent-clients.json"), agent, redirect);
  console.log(`agent:         ${c.agent}\nclient_id:     ${c.client_id}\nclient_secret: ${c.client_secret}\n`);
  console.log("Shown once. Give it to the process that runs the agent (its environment or secret store), not to the model.");
  console.log("Restart `gdm serve-http` to load it.");
  return 0;
}

function readAdminUrl(): string {
  const adminFile = join(paths.keys, "pg-admin.json");
  const url =
    process.env.GDM_PG_ADMIN_URL ?? (existsSync(adminFile) ? (JSON.parse(readFileSync(adminFile, "utf8")) as { admin_url: string }).admin_url : "");
  if (!url) process.stderr.write(`set GDM_PG_ADMIN_URL (used only here, never by the server) or write ${adminFile}\n`);
  return url;
}

async function pgStateSetup(): Promise<number> {
  const admin = readAdminUrl();
  if (!admin) return 2;
  const url = await setupStateRole(admin, join(paths.keys, "pg-state.json"));
  console.log(`state login ${url}`);
  console.log("Serve with GDM_STATE_STORE=postgres; every server pointed at this database shares requests, quotas and the audit log.");
  return 0;
}

async function pgSetup(): Promise<number> {
  const adminUrl = readAdminUrl();
  if (!adminUrl) return 2;
  const policy = loadPolicy(paths.policy);
  const r = await setupPostgres(adminUrl, policy, loadDirectory(paths.principals, policy), paths.data, join(paths.keys, "pg-gateway.json"));
  console.log(`loaded ${Object.entries(r.rows).map(([t, n]) => `${t} ${n}`).join(", ")}`);
  console.log(`${r.scopes} scope roles (person role x agent x row filter), gateway ${r.gatewayUrl}`);
  console.log("Serve with GDM_BACKEND=postgres. The server holds only the gateway login, which has no privileges of its own.");
  return 0;
}

function opt(rest: string[], name: string): string | undefined {
  const i = rest.indexOf(name);
  return i >= 0 ? rest[i + 1] : undefined;
}

function num(rest: string[], name: string): number | undefined {
  const v = opt(rest, name);
  return v === undefined ? undefined : Number(v);
}

async function paymentsWorker(rest: string[]): Promise<number> {
  const providerUrl = opt(rest, "--provider") ?? process.env.GDM_PAYMENTS_URL;
  if (!providerUrl) {
    process.stderr.write("usage: gdm payments-worker --provider URL [--once | --until-idle] [--batch N] [--timeout-ms N] [--lease-ms N] [--max-attempts N]\n");
    return 2;
  }
  const store = openStore();
  const o = {
    store,
    providerUrl,
    batch: num(rest, "--batch"),
    timeoutMs: num(rest, "--timeout-ms"),
    leaseMs: num(rest, "--lease-ms"),
    maxAttempts: num(rest, "--max-attempts"),
    baseDelayMs: num(rest, "--base-delay-ms"),
    // Faults for tests only.
    duplicate: num(rest, "--duplicate"),
    crashAfterSend: num(rest, "--crash-after-send"),
    log: (l: string) => process.stderr.write(`payments-worker: ${l}\n`),
  };
  const pass = rest.includes("--once") ? await workOnce(o) : await runWorker({ ...o, untilIdle: rest.includes("--until-idle") });
  console.log(JSON.stringify(pass));
  await store.close();
  return 0;
}

async function paymentsCmd(rest: string[]): Promise<number> {
  const store = openStore();
  try {
    if (rest[0] === "requeue" && rest[1]) {
      const ok = await store.requeuePayment(rest[1], new Date().toISOString());
      console.log(ok ? `requeued ${rest[1]}` : `${rest[1]} is not dead`);
      return ok ? 0 : 1;
    }
    const all = await store.payments();
    for (const p of rest[0] === "dead" ? all.filter((x) => x.status === "dead") : all) {
      console.log(`${p.requestId}  ${p.status.padEnd(7)}  order ${p.orderId}  ${p.amount}  attempts ${p.attempts}${p.lastError ? `  last error: ${p.lastError}` : ""}`);
    }
    return 0;
  } finally {
    await store.close();
  }
}

async function reconcileCmd(rest: string[]): Promise<number> {
  const providerUrl = opt(rest, "--provider") ?? process.env.GDM_PAYMENTS_URL;
  if (!providerUrl) {
    process.stderr.write("usage: gdm reconcile --provider URL\n");
    return 2;
  }
  const store = openStore();
  try {
    const r = await reconcile(store, await fetchProviderRefunds(providerUrl));
    console.log(JSON.stringify(r, null, 2));
    return mismatchCount(r) === 0 ? 0 : 1;
  } finally {
    await store.close();
  }
}

async function fakePayments(rest: string[]): Promise<number> {
  const p = await startFakeProvider(
    {
      failBefore: num(rest, "--fail-before"),
      failAfter: num(rest, "--fail-after"),
      slow: num(rest, "--slow"),
      slowMs: num(rest, "--slow-ms"),
      seed: num(rest, "--seed"),
      ignoreKey: rest.includes("--ignore-idempotency-key"),
    },
    num(rest, "--port") ?? 9710,
  );
  process.stderr.write(`fake payment provider on ${p.url} (testing only)\n`);
  return new Promise(() => {});
}

function stateWhere(): string {
  return process.env.GDM_STATE_STORE === "postgres" ? `Postgres schema ${process.env.GDM_STATE_SCHEMA ?? "gdm_state"}` : paths.state;
}

function usage(): string {
  return `gdm serve | serve-http | approvals [--all] | approve <id> --as <subject> | reject <id> --as <subject> | agent-client <agent> | pg-setup | pg-state-setup | payments-worker --provider URL | payments | reconcile --provider URL | fake-payments | audit verify | audit tail [-n N]\n`;
}

main(process.argv.slice(2)).then(
  (code) => {
    if (!["serve", "serve-http", "fake-payments"].includes(process.argv[2] ?? "")) process.exit(code);
  },
  (err) => {
    process.stderr.write(`${(err as Error).message}\n`);
    process.exit(1);
  },
);
