/**
 * A small local OAuth 2.1 authorization server for the MCP HTTP transport.
 *
 * - Dynamic client registration, authorization code + PKCE, refresh tokens
 *   (protocol handling by the MCP SDK's mcpAuthRouter; this file is the provider).
 * - Sign-in is a local demo page: pick one of the example people in
 *   config/principals.yaml. There are no passwords; it stands in for a company IdP.
 * - Access tokens are ES256 JWTs carrying sub, role and attributes, with the MCP
 *   server's URL as audience. The resource server verifies them with the JWKS.
 * - Agents are pre-registered confidential clients (agent-clients.json, written by
 *   `gdm agent-client`). A token issued to an agent's client also carries
 *   act = { sub: <agent> } (RFC 8693): the person is the subject, the agent the actor.
 *   An agent gets one either by the normal sign-in flow with its own client, or by
 *   exchanging a person's access token (RFC 8693 token exchange, POST /token).
 */
import { randomBytes, randomUUID, timingSafeEqual, createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import express, { type Response } from "express";
import { exportJWK, generateKeyPair, importJWK, jwtVerify, SignJWT, calculateJwkThumbprint, type JWK, type CryptoKey } from "jose";
import type { AuthorizationParams, OAuthServerProvider } from "@modelcontextprotocol/sdk/server/auth/provider.js";
import type { OAuthRegisteredClientsStore } from "@modelcontextprotocol/sdk/server/auth/clients.js";
import { mcpAuthRouter } from "@modelcontextprotocol/sdk/server/auth/router.js";
import { InvalidGrantError, InvalidTokenError } from "@modelcontextprotocol/sdk/server/auth/errors.js";
import type { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js";
import type { OAuthClientInformationFull, OAuthTokens } from "@modelcontextprotocol/sdk/shared/auth.js";
import type { Directory } from "./identity.js";
import type { AgentPolicy } from "./policy.js";

export const TOKEN_EXCHANGE = "urn:ietf:params:oauth:grant-type:token-exchange";
export const ACCESS_TOKEN_TYPE = "urn:ietf:params:oauth:token-type:access_token";

/** A registered agent's OAuth client. The secret stays with whoever runs the agent, never the model. */
export interface AgentClient {
  client_id: string;
  client_secret: string;
  agent: string;
  redirect_uris: string[];
  client_name?: string;
}

export function loadAgentClients(file: string): AgentClient[] {
  return existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as AgentClient[]) : [];
}

/** Registers a new client for an agent and returns it (the only time the secret is shown). */
export function addAgentClient(file: string, agent: string, redirectUris: string[]): AgentClient {
  const all = loadAgentClients(file);
  const c: AgentClient = {
    client_id: `agent-${agent}-${randomBytes(4).toString("hex")}`,
    client_secret: randomBytes(32).toString("base64url"),
    agent,
    redirect_uris: redirectUris,
    client_name: agent,
  };
  mkdirSync(join(file, ".."), { recursive: true });
  writeFileSync(file, JSON.stringify([...all, c], null, 2), { mode: 0o600 });
  return c;
}

export interface SigningKey {
  kid: string;
  privateKey: CryptoKey;
  publicJwk: JWK;
}

/** Loads the signing key from dir, creating it on first use. */
export async function loadOrCreateKey(dir: string): Promise<SigningKey> {
  const path = join(dir, "as-signing-key.jwk.json");
  let jwk: JWK;
  if (existsSync(path)) {
    jwk = JSON.parse(readFileSync(path, "utf8"));
  } else {
    const { privateKey } = await generateKeyPair("ES256", { extractable: true });
    jwk = await exportJWK(privateKey);
    mkdirSync(dir, { recursive: true });
    writeFileSync(path, JSON.stringify(jwk), { mode: 0o600 });
  }
  return keyFromJwk(jwk);
}

export async function keyFromJwk(jwk: JWK): Promise<SigningKey> {
  const { d: _d, ...pub } = jwk;
  const kid = await calculateJwkThumbprint(pub);
  const privateKey = (await importJWK({ ...jwk, alg: "ES256" }, "ES256")) as CryptoKey;
  return { kid, privateKey, publicJwk: { ...pub, kid, alg: "ES256", use: "sig" } };
}

export async function newEphemeralKey(): Promise<SigningKey> {
  const { privateKey } = await generateKeyPair("ES256", { extractable: true });
  return keyFromJwk(await exportJWK(privateKey));
}

class ClientsStore implements OAuthRegisteredClientsStore {
  private clients = new Map<string, OAuthClientInformationFull>();
  /** client_id -> agent, for the pre-registered agent clients only. */
  readonly agentOf = new Map<string, string>();

  constructor(private readonly file?: string, agentClients: AgentClient[] = []) {
    if (file && existsSync(file)) {
      for (const c of JSON.parse(readFileSync(file, "utf8")) as OAuthClientInformationFull[]) this.clients.set(c.client_id, c);
    }
    for (const a of agentClients) {
      this.agentOf.set(a.client_id, a.agent);
      this.clients.set(a.client_id, {
        client_id: a.client_id,
        client_secret: a.client_secret,
        client_name: a.client_name ?? a.agent,
        redirect_uris: a.redirect_uris,
        token_endpoint_auth_method: "client_secret_post",
        grant_types: ["authorization_code", "refresh_token", TOKEN_EXCHANGE],
      } as OAuthClientInformationFull);
    }
  }

  getClient(id: string) {
    return this.clients.get(id);
  }

  registerClient(c: Omit<OAuthClientInformationFull, "client_id" | "client_id_issued_at">) {
    const full: OAuthClientInformationFull = { ...c, client_id: randomUUID(), client_id_issued_at: Math.floor(Date.now() / 1000) };
    this.clients.set(full.client_id, full);
    if (this.file) writeFileSync(this.file, JSON.stringify([...this.clients.values()], null, 2));
    return full;
  }
}

interface PendingAuth {
  clientId: string;
  params: AuthorizationParams;
  expiresAt: number;
}

interface IssuedCode {
  clientId: string;
  subject: string;
  params: AuthorizationParams;
  expiresAt: number;
}

interface RefreshGrant {
  clientId: string;
  subject: string;
  resource?: string;
  scopes: string[];
}

export interface AuthServerOptions {
  issuer: URL;
  directory: Directory;
  key: SigningKey;
  /** Audience used when a client does not send the RFC 8707 resource parameter. */
  defaultResource: URL;
  tokenTtlSeconds?: number;
  clientsFile?: string;
  /** Registered agents (policy.agents): who may use each one. */
  agents?: Record<string, AgentPolicy>;
  agentClients?: AgentClient[];
}

export class LocalAuthProvider implements OAuthServerProvider {
  readonly clientsStore: ClientsStore;
  private pending = new Map<string, PendingAuth>();
  private codes = new Map<string, IssuedCode>();
  private refresh = new Map<string, RefreshGrant>();

  constructor(private readonly o: AuthServerOptions) {
    this.clientsStore = new ClientsStore(o.clientsFile, o.agentClients);
  }

  /** The agent behind a client, or undefined for a person's own (self-registered) client. */
  agentFor(clientId: string): string | undefined {
    return this.clientsStore.agentOf.get(clientId);
  }

  /** Throws unless the person's role may use the agent. */
  private checkAgentFor(agent: string, subject: string) {
    const a = this.o.agents?.[agent];
    const person = this.o.directory.get(subject);
    if (!a || !person) throw new InvalidGrantError(`agent ${agent} is not registered`);
    if (!a.used_by_roles.includes(person.role)) throw new InvalidGrantError(`agent ${agent} may not act for role ${person.role}`);
  }

  async authorize(client: OAuthClientInformationFull, params: AuthorizationParams, res: Response): Promise<void> {
    const id = randomBytes(16).toString("hex");
    this.pending.set(id, { clientId: client.client_id, params, expiresAt: Date.now() + 10 * 60_000 });
    const agent = this.agentFor(client.client_id);
    const info = agent ? { name: agent, roles: this.o.agents?.[agent]?.used_by_roles ?? [] } : undefined;
    res.type("html").send(signInPage(id, client, params, this.o.directory, info));
  }

  /** POST /login from the sign-in page. */
  completeSignIn(pendingId: string, subject: string): string {
    const p = this.pending.get(pendingId);
    this.pending.delete(pendingId);
    if (!p || p.expiresAt < Date.now()) throw new Error("sign-in expired; start again from the client");
    if (!this.o.directory.has(subject)) throw new Error("unknown person");
    const agent = this.agentFor(p.clientId);
    if (agent) this.checkAgentFor(agent, subject);
    const code = randomBytes(24).toString("base64url");
    this.codes.set(code, { clientId: p.clientId, subject, params: p.params, expiresAt: Date.now() + 5 * 60_000 });
    const url = new URL(p.params.redirectUri);
    url.searchParams.set("code", code);
    if (p.params.state) url.searchParams.set("state", p.params.state);
    return url.toString();
  }

  async challengeForAuthorizationCode(client: OAuthClientInformationFull, code: string): Promise<string> {
    const c = this.codes.get(code);
    if (!c || c.clientId !== client.client_id) throw new InvalidGrantError("invalid authorization code");
    return c.params.codeChallenge;
  }

  async exchangeAuthorizationCode(
    client: OAuthClientInformationFull,
    code: string,
    _verifier?: string,
    redirectUri?: string,
    resource?: URL,
  ): Promise<OAuthTokens> {
    const c = this.codes.get(code);
    this.codes.delete(code); // single use
    if (!c || c.clientId !== client.client_id || c.expiresAt < Date.now()) throw new InvalidGrantError("invalid authorization code");
    if (redirectUri && redirectUri !== c.params.redirectUri) throw new InvalidGrantError("redirect_uri mismatch");
    const aud = (resource ?? c.params.resource ?? this.o.defaultResource).toString();
    if (c.params.resource && resource && c.params.resource.toString() !== resource.toString()) {
      throw new InvalidGrantError("resource differs from the one authorized");
    }
    return this.issue(client.client_id, c.subject, aud, c.params.scopes ?? []);
  }

  async exchangeRefreshToken(client: OAuthClientInformationFull, token: string, scopes?: string[], resource?: URL): Promise<OAuthTokens> {
    const g = this.refresh.get(token);
    this.refresh.delete(token); // rotate
    if (!g || g.clientId !== client.client_id) throw new InvalidGrantError("invalid refresh token");
    const aud = resource?.toString() ?? g.resource ?? this.o.defaultResource.toString();
    return this.issue(client.client_id, g.subject, aud, scopes ?? g.scopes);
  }

  async verifyAccessToken(token: string): Promise<AuthInfo> {
    return verifyWithKey(token, this.o.key.publicJwk, this.o.issuer, undefined);
  }

  /**
   * RFC 8693 token exchange: an agent's client trades a person's access token for one that names
   * the agent as the actor. The new token never outlives the person's, and has no refresh token.
   */
  async exchangeToken(body: Record<string, unknown>): Promise<Record<string, unknown>> {
    const clientId = String(body.client_id ?? "");
    const secret = String(body.client_secret ?? "");
    const client = this.clientsStore.getClient(clientId);
    const agent = this.agentFor(clientId);
    if (!client || !agent || !client.client_secret || !sameSecret(client.client_secret, secret)) {
      throw new TokenExchangeError("invalid_client", "token exchange needs a registered agent client and its secret");
    }
    if (body.subject_token_type !== ACCESS_TOKEN_TYPE) {
      throw new TokenExchangeError("invalid_request", `subject_token_type must be ${ACCESS_TOKEN_TYPE}`);
    }
    const aud = String(body.resource ?? body.audience ?? this.o.defaultResource.toString());
    if (aud !== this.o.defaultResource.toString()) {
      throw new TokenExchangeError("invalid_target", `tokens can only be issued for ${this.o.defaultResource}`);
    }
    let subject: AuthInfo;
    try {
      subject = await verifyWithKey(String(body.subject_token ?? ""), this.o.key.publicJwk, this.o.issuer, this.o.defaultResource);
    } catch (e) {
      throw new TokenExchangeError("invalid_grant", (e as Error).message);
    }
    const p = subject.extra!.principal as { subject: string; agent?: string };
    if (p.agent !== undefined) {
      throw new TokenExchangeError("invalid_grant", `subject token already acts through agent ${p.agent}; no re-delegation`);
    }
    try {
      this.checkAgentFor(agent, p.subject);
    } catch (e) {
      throw new TokenExchangeError("invalid_grant", (e as Error).message);
    }
    const now = Math.floor(Date.now() / 1000);
    const ttl = Math.min(this.o.tokenTtlSeconds ?? 3600, (subject.expiresAt ?? now) - now);
    if (ttl <= 0) throw new TokenExchangeError("invalid_grant", "subject token expired");
    const access = await this.sign(clientId, p.subject, aud, subject.scopes, ttl, agent);
    return { access_token: access, issued_token_type: ACCESS_TOKEN_TYPE, token_type: "Bearer", expires_in: ttl };
  }

  private async sign(clientId: string, subject: string, aud: string, scopes: string[], ttl: number, agent?: string): Promise<string> {
    const person = this.o.directory.get(subject)!;
    const now = Math.floor(Date.now() / 1000);
    return new SignJWT({
      role: person.role,
      attrs: person.attributes,
      client_id: clientId,
      scope: scopes.join(" "),
      ...(agent ? { act: { sub: agent } } : {}),
    })
      .setProtectedHeader({ alg: "ES256", kid: this.o.key.kid, typ: "at+jwt" })
      .setIssuer(this.o.issuer.toString())
      .setSubject(subject)
      .setAudience(aud)
      .setIssuedAt(now)
      .setExpirationTime(now + ttl)
      .setJti(randomUUID())
      .sign(this.o.key.privateKey);
  }

  private async issue(clientId: string, subject: string, aud: string, scopes: string[]): Promise<OAuthTokens> {
    const ttl = this.o.tokenTtlSeconds ?? 3600;
    const agent = this.agentFor(clientId);
    if (agent) this.checkAgentFor(agent, subject);
    const access = await this.sign(clientId, subject, aud, scopes, ttl, agent);
    const refreshToken = randomBytes(32).toString("base64url");
    this.refresh.set(refreshToken, { clientId, subject, resource: aud, scopes });
    return { access_token: access, token_type: "Bearer", expires_in: ttl, refresh_token: refreshToken, scope: scopes.join(" ") };
  }
}

/** Verifies a JWT access token; used by the resource server with the issuer's JWKS. */
export async function verifyWithKey(
  token: string,
  key: JWK | ((h: unknown, t: unknown) => Promise<CryptoKey>),
  issuer: URL,
  audience: URL | undefined,
): Promise<AuthInfo> {
  try {
    const k = typeof key === "function" ? key : await importJWK(key, "ES256");
    const { payload } = await jwtVerify(token, k as Parameters<typeof jwtVerify>[1], {
      issuer: issuer.toString(),
      audience: audience?.toString(),
      algorithms: ["ES256"],
      typ: "at+jwt",
    });
    const act = payload.act as { sub?: unknown; act?: unknown } | undefined;
    if (act !== undefined && (typeof act !== "object" || typeof act.sub !== "string" || act.act !== undefined)) {
      throw new Error("act claim must name exactly one agent (no delegation chains)");
    }
    return {
      token,
      clientId: String(payload.client_id ?? ""),
      scopes: String(payload.scope ?? "").split(" ").filter(Boolean),
      expiresAt: payload.exp,
      resource: audience,
      extra: {
        principal: {
          subject: String(payload.sub),
          role: String(payload.role),
          attributes: (payload.attrs ?? {}) as Record<string, string>,
          ...(act ? { agent: act.sub as string } : {}),
          clientId: String(payload.client_id ?? ""),
        },
      },
    };
  } catch (e) {
    throw new InvalidTokenError(`invalid access token: ${(e as Error).message}`);
  }
}

export function createAuthApp(provider: LocalAuthProvider, o: AuthServerOptions): express.Express {
  const app = express();
  app.get("/jwks.json", (_req, res) => {
    res.json({ keys: [o.key.publicJwk] });
  });
  app.post("/login", express.urlencoded({ extended: false }), (req, res) => {
    try {
      res.redirect(302, provider.completeSignIn(String(req.body.pending ?? ""), String(req.body.subject ?? "")));
    } catch (e) {
      res.status(400).type("text").send((e as Error).message);
    }
  });
  // RFC 8693 token exchange; every other grant goes on to the SDK's token handler.
  app.post("/token", express.urlencoded({ extended: false }), async (req, res, next) => {
    if (req.body?.grant_type !== TOKEN_EXCHANGE) return next();
    res.set("Cache-Control", "no-store");
    try {
      res.json(await provider.exchangeToken(req.body as Record<string, unknown>));
    } catch (e) {
      const err = e instanceof TokenExchangeError ? e : new TokenExchangeError("invalid_request", (e as Error).message);
      res.status(err.code === "invalid_client" ? 401 : 400).json({ error: err.code, error_description: err.message });
    }
  });
  app.use(mcpAuthRouter({ provider, issuerUrl: o.issuer, resourceServerUrl: o.defaultResource, resourceName: "governed-data-mcp" }));
  return app;
}

export class TokenExchangeError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
  }
}

function sameSecret(a: string, b: string): boolean {
  const h = (x: string) => createHash("sha256").update(x).digest();
  return timingSafeEqual(h(a), h(b));
}

function signInPage(
  pendingId: string,
  client: OAuthClientInformationFull,
  params: AuthorizationParams,
  dir: Directory,
  agent?: { name: string; roles: string[] },
): string {
  const rows = [...dir.values()]
    .filter((p) => !agent || agent.roles.includes(p.role))
    .map(
      (p) =>
        `<button name="subject" value="${esc(p.subject)}"><b>${esc(p.subject)}</b><span>${esc(p.role)}${
          Object.keys(p.attributes).length ? ` · ${esc(Object.entries(p.attributes).map(([k, v]) => `${k}=${v}`).join(", "))}` : ""
        }</span></button>`,
    )
    .join("\n");
  return `<!doctype html><html><head><meta charset="utf-8"><title>Sign in · governed-data-mcp</title>
<style>body{font:15px system-ui,sans-serif;max-width:560px;margin:40px auto;padding:0 16px;color:#1f2328}
h1{font-size:20px}p{color:#59636e}form{display:grid;gap:8px}
button{display:flex;justify-content:space-between;gap:12px;padding:10px 12px;border:1px solid #d1d9e0;border-radius:8px;background:#fff;cursor:pointer;text-align:left;font:inherit}
button:hover{border-color:#0969da}span{color:#59636e}</style></head><body>
<h1>Sign in to governed-data-mcp</h1>
<p>${agent ? `Agent <b>${esc(agent.name)}</b> (a registered agent) wants to act for you. It can do only what both your role and the agent's registration allow. ` : ""}<b>${esc(client.client_name ?? client.client_id)}</b> wants to query data on your behalf${
    params.resource ? ` at <code>${esc(params.resource.toString())}</code>` : ""
  }. This is a local demo identity provider: choose who you are. What you can see depends on that person's role.</p>
<form method="post" action="/login"><input type="hidden" name="pending" value="${esc(pendingId)}">
${rows}
</form></body></html>`;
}

function esc(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}
