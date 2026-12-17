/**
 * Agent identity end to end, in process: local authorization server with two registered agent
 * clients + HTTP MCP resource server. Covers RFC 8693 token exchange, the sign-in flow with an
 * agent's own client, what the MCP server then allows, and the token misuse it must refuse.
 */
import { createHash, randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { decodeJwt, SignJWT } from "jose";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { createOAuthMetadata } from "@modelcontextprotocol/sdk/server/auth/router.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createResourceApp } from "../src/http.js";
import { loadDirectory } from "../src/identity.js";
import {
  ACCESS_TOKEN_TYPE,
  createAuthApp,
  LocalAuthProvider,
  newEphemeralKey,
  TOKEN_EXCHANGE,
  type AgentClient,
  type SigningKey,
} from "../src/oauth.js";
import { loadPolicy } from "../src/policy.js";
import { Service } from "../src/service.js";
import { State } from "../src/state.js";
import { makeEngine, POLICY_PATH, ROOT } from "./helpers.js";

let authSrv: Server, mcpSrv: Server;
let issuer: URL, mcpUrl: URL, key: SigningKey, state: State;
const REDIRECT = "http://localhost:53683/callback";
const bot: AgentClient = {
  client_id: "agent-support-bot-test",
  client_secret: randomBytes(32).toString("base64url"),
  agent: "support-bot",
  redirect_uris: [REDIRECT],
};
const reporter: AgentClient = {
  client_id: "agent-analytics-test",
  client_secret: randomBytes(32).toString("base64url"),
  agent: "analytics-agent",
  redirect_uris: [REDIRECT],
};

function listen(s: Server): Promise<number> {
  return new Promise((r) => s.listen(0, "127.0.0.1", () => r((s.address() as AddressInfo).port)));
}

beforeAll(async () => {
  const policy = loadPolicy(POLICY_PATH);
  const directory = loadDirectory(join(ROOT, "config", "principals.yaml"), policy);
  state = new State(":memory:");
  const service = new Service(await makeEngine(), state);
  authSrv = createServer();
  mcpSrv = createServer();
  issuer = new URL(`http://localhost:${await listen(authSrv)}`);
  mcpUrl = new URL(`http://localhost:${await listen(mcpSrv)}/mcp`);
  key = await newEphemeralKey();
  const opts = { issuer, directory, key, defaultResource: mcpUrl, agents: policy.agents, agentClients: [bot, reporter] };
  const provider = new LocalAuthProvider(opts);
  authSrv.on("request", createAuthApp(provider, opts));
  mcpSrv.on("request", createResourceApp(service, { mcpUrl, issuer, oauthMetadata: createOAuthMetadata({ provider, issuerUrl: issuer }) }));
});

afterAll(() => {
  authSrv?.close();
  mcpSrv?.close();
});

/** Authorization code + PKCE. With `client`, the agent's own confidential client; otherwise a self-registered one. */
async function signIn(subject: string, client?: AgentClient, resource = mcpUrl.toString()) {
  let clientId = client?.client_id;
  if (!clientId) {
    const reg = await (
      await fetch(new URL("/register", issuer), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ client_name: "person's client", redirect_uris: [REDIRECT], token_endpoint_auth_method: "none", grant_types: ["authorization_code"], response_types: ["code"] }),
      })
    ).json();
    clientId = reg.client_id as string;
  }
  const verifier = randomBytes(32).toString("base64url");
  const authz = new URL("/authorize", issuer);
  Object.entries({
    response_type: "code",
    client_id: clientId,
    redirect_uri: REDIRECT,
    code_challenge: createHash("sha256").update(verifier).digest("base64url"),
    code_challenge_method: "S256",
    resource,
  }).forEach(([k, v]) => authz.searchParams.set(k, v));
  const page = await (await fetch(authz)).text();
  const pending = /name="pending" value="([0-9a-f]+)"/.exec(page)![1]!;
  const login = await fetch(new URL("/login", issuer), {
    method: "POST",
    redirect: "manual",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ pending, subject }),
  });
  if (login.status !== 302) return { status: login.status, body: { error: await login.text() }, page, clientId };
  const code = new URL(login.headers.get("location")!).searchParams.get("code")!;
  const res = await fetch(new URL("/token", issuer), {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code,
      code_verifier: verifier,
      client_id: clientId,
      ...(client ? { client_secret: client.client_secret } : {}),
      redirect_uri: REDIRECT,
      resource,
    }),
  });
  return { status: res.status, body: await res.json(), page, clientId };
}

async function exchange(subjectToken: string, client: { client_id: string; client_secret?: string }, extra: Record<string, string> = {}) {
  const res = await fetch(new URL("/token", issuer), {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: TOKEN_EXCHANGE,
      client_id: client.client_id,
      client_secret: client.client_secret ?? "",
      subject_token: subjectToken,
      subject_token_type: ACCESS_TOKEN_TYPE,
      resource: mcpUrl.toString(),
      ...extra,
    }),
  });
  return { status: res.status, body: await res.json() };
}

async function personToken(subject: string): Promise<string> {
  const r = await signIn(subject);
  expect(r.status).toBe(200);
  return r.body.access_token as string;
}

async function mcpWith(token: string) {
  const client = new Client({ name: "agent", version: "0" });
  await client.connect(new StreamableHTTPClientTransport(mcpUrl, { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
  return client;
}

async function callJson(client: Client, name: string, args: Record<string, unknown>) {
  const r = await client.callTool({ name, arguments: args });
  return JSON.parse((r.content as { text: string }[])[0]!.text);
}

const status = (token: string) =>
  fetch(mcpUrl, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${token}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  }).then((r) => r.status);

describe("token exchange (RFC 8693)", () => {
  it("a person's token becomes a token for the agent acting for that person", async () => {
    const person = await personToken("sam@corp.example");
    const r = await exchange(person, bot);
    expect(r.status).toBe(200);
    expect(r.body.issued_token_type).toBe(ACCESS_TOKEN_TYPE);
    expect(r.body.refresh_token).toBeUndefined();
    const claims = decodeJwt(r.body.access_token);
    expect(claims.sub).toBe("sam@corp.example");
    expect(claims.act).toEqual({ sub: "support-bot" });
    expect(claims.client_id).toBe(bot.client_id);
    expect(claims.exp!).toBeLessThanOrEqual(decodeJwt(person).exp!);

    const c = await mcpWith(r.body.access_token);
    const ds = await callJson(c, "list_datasets", {});
    expect(ds.principal).toEqual({ subject: "sam@corp.example", role: "support_agent", agent: "support-bot" });
    const phone = await callJson(c, "query", { sql: "SELECT phone FROM customers LIMIT 1" });
    expect(phone.reasons).toMatchObject([{ code: "COLUMN_NOT_ALLOWED", deniedBy: "agent" }]);
    const own = await callJson(c, "query", { sql: "SELECT DISTINCT region FROM customers" });
    expect(own.rows).toEqual([{ region: "EMEA" }]);
    await c.close();
  });

  it("the agent's tools are the only ones listed", async () => {
    const r = await exchange(await personToken("pat@corp.example"), reporter);
    const c = await mcpWith(r.body.access_token);
    const names = (await c.listTools()).tools.map((t) => t.name).sort();
    expect(names).toEqual(["describe_table", "list_datasets", "query"]);
    const res = await c.callTool({ name: "request_action", arguments: { action: "issue_refund", args: {} } });
    expect(res.isError).toBe(true);
    await c.close();
  });

  it("refused: wrong secret, a client that is not an agent, or no secret", async () => {
    const person = await personToken("sam@corp.example");
    expect((await exchange(person, { ...bot, client_secret: "guess" })).body.error).toBe("invalid_client");
    const own = await signIn("sam@corp.example");
    expect((await exchange(person, { client_id: own.clientId! })).body.error).toBe("invalid_client");
    expect((await exchange(person, { client_id: bot.client_id })).body.error).toBe("invalid_client");
  });

  it("refused: an agent the person's role may not use", async () => {
    const r = await exchange(await personToken("ana@corp.example"), bot);
    expect(r.body.error).toBe("invalid_grant");
    expect(r.body.error_description).toMatch(/may not act for role analyst/);
  });

  it("refused: re-delegating an agent's token to another agent, or to itself", async () => {
    const delegated = (await exchange(await personToken("harper@corp.example"), reporter)).body.access_token;
    const again = await exchange(delegated, reporter);
    expect(again.body.error).toBe("invalid_grant");
    expect(again.body.error_description).toMatch(/no re-delegation/);
    const samBot = (await exchange(await personToken("sam@corp.example"), bot)).body.access_token;
    expect((await exchange(samBot, reporter)).body.error).toBe("invalid_grant");
  });

  it("refused: another audience, or a subject token minted for another service", async () => {
    const person = await personToken("sam@corp.example");
    expect((await exchange(person, bot, { resource: "http://localhost:1/other" })).body.error).toBe("invalid_target");
    const other = await signIn("sam@corp.example", undefined, "http://localhost:1/other");
    expect((await exchange(other.body.access_token, bot)).body.error).toBe("invalid_grant");
    expect((await exchange("not-a-jwt", bot)).body.error).toBe("invalid_grant");
  });
});

describe("sign-in with the agent's own client", () => {
  it("issues a token with the agent as actor; the page offers only people who may use it", async () => {
    const r = await signIn("sky@corp.example", bot);
    expect(r.status).toBe(200);
    expect(decodeJwt(r.body.access_token).act).toEqual({ sub: "support-bot" });
    expect(r.page).toContain("Agent <b>support-bot</b>");
    expect(r.page).not.toContain("ana@corp.example");
  });

  it("a person whose role may not use the agent cannot sign in through it", async () => {
    const r = await signIn("ana@corp.example", bot);
    expect(r.status).toBe(400);
  });
});

describe("the resource server checks the actor too", () => {
  const forge = async (claims: Record<string, unknown>, signer = key) =>
    new SignJWT({ role: "support_agent", attrs: { region: "EMEA" }, client_id: "x", ...claims })
      .setProtectedHeader({ alg: "ES256", kid: signer.kid, typ: "at+jwt" })
      .setIssuer(issuer.toString())
      .setSubject("sam@corp.example")
      .setAudience(mcpUrl.toString())
      .setIssuedAt()
      .setExpirationTime("10m")
      .sign(signer.privateKey);

  it("an agent claim written by anyone but the issuer is refused", async () => {
    expect(await status(await forge({ act: { sub: "support-bot" } }, await newEphemeralKey()))).toBe(401);
  });

  it("an unregistered agent, an agent for another role, or a delegation chain is refused", async () => {
    expect(await status(await forge({ act: { sub: "root-agent" } }))).toBe(401);
    expect(await status(await forge({ act: { sub: "analytics-agent" } }))).toBe(401); // support_agent may not use it
    expect(await status(await forge({ act: { sub: "support-bot", act: { sub: "analytics-agent" } } }))).toBe(401);
    expect(await status(await forge({ act: { sub: "support-bot" } }))).toBe(200);
  });
});

describe("credentials stay out of results and logs", () => {
  it("no token or client secret appears in tool results or the audit log", async () => {
    const person = await personToken("sam@corp.example");
    const delegated = (await exchange(person, bot)).body.access_token as string;
    const c = await mcpWith(delegated);
    const outputs = [
      await callJson(c, "list_datasets", {}),
      await callJson(c, "describe_table", { table: "customers" }),
      await callJson(c, "query", { sql: "SELECT customer_id, email FROM customers LIMIT 2" }),
      await callJson(c, "query", { sql: "SELECT secret FROM nowhere" }),
    ];
    await c.close();
    const haystack = JSON.stringify(outputs) + JSON.stringify((await state.entries()));
    for (const needle of [person, delegated, bot.client_secret, reporter.client_secret]) {
      expect(haystack).not.toContain(needle);
    }
    const last = (await state.entries()).filter((e) => e.agent === "support-bot").at(-1)!;
    expect(last.clientId).toBe(bot.client_id);
    expect((await state.verify()).ok).toBe(true);
  });
});
