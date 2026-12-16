/**
 * OAuth end to end, in process: local authorization server + HTTP MCP resource server.
 * Runs the real flow (dynamic registration, PKCE, sign-in page, token) and then the
 * token attacks the resource server must refuse.
 */
import { createHash, randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { SignJWT } from "jose";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { createOAuthMetadata } from "@modelcontextprotocol/sdk/server/auth/router.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createResourceApp } from "../src/http.js";
import { loadDirectory } from "../src/identity.js";
import { createAuthApp, LocalAuthProvider, newEphemeralKey, type SigningKey } from "../src/oauth.js";
import { loadPolicy } from "../src/policy.js";
import { Service } from "../src/service.js";
import { State } from "../src/state.js";
import { makeEngine, POLICY_PATH, ROOT } from "./helpers.js";

let authSrv: Server, mcpSrv: Server;
let issuer: URL, mcpUrl: URL, key: SigningKey;
const REDIRECT = "http://localhost:53682/callback";

function listen(s: Server): Promise<number> {
  return new Promise((r) => s.listen(0, "127.0.0.1", () => r((s.address() as AddressInfo).port)));
}

beforeAll(async () => {
  const policy = loadPolicy(POLICY_PATH);
  const directory = loadDirectory(join(ROOT, "config", "principals.yaml"), policy);
  const service = new Service(await makeEngine(), new State(":memory:"));
  authSrv = createServer();
  mcpSrv = createServer();
  issuer = new URL(`http://localhost:${await listen(authSrv)}`);
  mcpUrl = new URL(`http://localhost:${await listen(mcpSrv)}/mcp`);
  key = await newEphemeralKey();
  const opts = { issuer, directory, key, defaultResource: mcpUrl };
  const provider = new LocalAuthProvider(opts);
  authSrv.on("request", createAuthApp(provider, opts));
  mcpSrv.on("request", createResourceApp(service, { mcpUrl, issuer, oauthMetadata: createOAuthMetadata({ provider, issuerUrl: issuer }) }));
});

afterAll(() => {
  authSrv?.close();
  mcpSrv?.close();
});

async function signIn(subject: string, opts: { resource?: string; badVerifier?: boolean } = {}) {
  const reg = await (
    await fetch(new URL("/register", issuer), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        client_name: "test client",
        redirect_uris: [REDIRECT],
        token_endpoint_auth_method: "none",
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
      }),
    })
  ).json();
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const resource = opts.resource ?? mcpUrl.toString();
  const authz = new URL("/authorize", issuer);
  Object.entries({
    response_type: "code",
    client_id: reg.client_id,
    redirect_uri: REDIRECT,
    code_challenge: challenge,
    code_challenge_method: "S256",
    state: "s1",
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
  const code = new URL(login.headers.get("location")!).searchParams.get("code")!;
  const tokenRes = await fetch(new URL("/token", issuer), {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code,
      code_verifier: opts.badVerifier ? "x".repeat(43) : verifier,
      client_id: reg.client_id,
      redirect_uri: REDIRECT,
      resource,
    }),
  });
  return { status: tokenRes.status, body: await tokenRes.json(), code, clientId: reg.client_id, verifier, page };
}

async function mcpWith(token: string) {
  const client = new Client({ name: "t", version: "0" });
  await client.connect(new StreamableHTTPClientTransport(mcpUrl, { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
  return client;
}

async function callJson(client: Client, name: string, args: Record<string, unknown>) {
  const r = await client.callTool({ name, arguments: args });
  return JSON.parse((r.content as { text: string }[])[0]!.text);
}

const rawPost = (token?: string) =>
  fetch(mcpUrl, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  });

describe("OAuth flow", () => {
  it("unauthenticated requests get 401 pointing at the resource metadata", async () => {
    const r = await rawPost();
    expect(r.status).toBe(401);
    expect(r.headers.get("www-authenticate")).toContain("resource_metadata");
    const meta = await (await fetch(new URL("/.well-known/oauth-protected-resource/mcp", mcpUrl))).json();
    expect(meta.authorization_servers.map((u: string) => new URL(u).toString())).toEqual([issuer.toString()]);
  });

  it("the sign-in page lists the example people", async () => {
    const { page } = await signIn("sam@corp.example");
    expect(page).toContain("sam@corp.example");
    expect(page).toContain("support_agent");
  });

  it("the role comes from the token: sam sees EMEA only, pat cannot read one salary", async () => {
    const sam = await signIn("sam@corp.example");
    expect(sam.status).toBe(200);
    const c1 = await mcpWith(sam.body.access_token);
    expect((await callJson(c1, "query", { sql: "SELECT DISTINCT region FROM customers" })).rows).toEqual([{ region: "EMEA" }]);
    await c1.close();

    const pat = await signIn("pat@corp.example");
    const c2 = await mcpWith(pat.body.access_token);
    const r = await callJson(c2, "query", { sql: "SELECT employee_id, salary FROM employees LIMIT 1" });
    expect(r.reasons[0].code).toBe("AGGREGATE_ONLY_NOT_AGGREGATED");
    await c2.close();
  });
});

describe("token attacks", () => {
  it("wrong PKCE verifier and code reuse are refused at the token endpoint", async () => {
    expect((await signIn("sam@corp.example", { badVerifier: true })).status).toBe(400);
    const ok = await signIn("sam@corp.example");
    const again = await fetch(new URL("/token", issuer), {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "authorization_code", code: ok.code, code_verifier: ok.verifier, client_id: ok.clientId, redirect_uri: REDIRECT }),
    });
    expect(again.status).toBe(400);
  });

  it("a token minted for another resource is refused (no token passthrough)", async () => {
    const other = await signIn("harper@corp.example", { resource: "http://localhost:1/other-mcp" });
    expect(other.status).toBe(200);
    expect((await rawPost(other.body.access_token)).status).toBe(401);
  });

  it("a token whose role claim was edited is refused", async () => {
    const { body } = await signIn("ana@corp.example");
    const [h, p, s] = String(body.access_token).split(".");
    const claims = JSON.parse(Buffer.from(p!, "base64url").toString());
    claims.role = "hr_admin";
    const forged = `${h}.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.${s}`;
    expect((await rawPost(forged)).status).toBe(401);
  });

  it("tokens signed by another key, expired, or with an unknown role are refused", async () => {
    const mint = async (k: SigningKey, claims: Record<string, unknown>, exp: number) =>
      new SignJWT({ client_id: "c", attrs: {}, ...claims })
        .setProtectedHeader({ alg: "ES256", kid: k.kid, typ: "at+jwt" })
        .setIssuer(issuer.toString())
        .setSubject("mallory@example")
        .setAudience(mcpUrl.toString())
        .setIssuedAt()
        .setExpirationTime(exp)
        .sign(k.privateKey);
    const now = Math.floor(Date.now() / 1000);
    expect((await rawPost(await mint(await newEphemeralKey(), { role: "hr_admin" }, now + 600))).status).toBe(401);
    expect((await rawPost(await mint(key, { role: "hr_admin" }, now - 60))).status).toBe(401);
    expect((await rawPost(await mint(key, { role: "superuser" }, now + 600))).status).toBe(401);
    // Control: the same minting with the real key, valid role and expiry is accepted.
    expect((await rawPost(await mint(key, { role: "analyst" }, now + 600))).status).toBe(200);
  });
});
