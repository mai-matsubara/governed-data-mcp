/**
 * MCP over Streamable HTTP, protected by OAuth bearer tokens.
 *
 * The principal is taken only from a verified access token: signature (issuer JWKS),
 * issuer, audience = this server's MCP URL, expiry, and a role the policy knows.
 * A token minted for another resource is rejected even if it is otherwise valid.
 */
import express from "express";
import { createRemoteJWKSet } from "jose";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { requireBearerAuth } from "@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js";
import { getOAuthProtectedResourceMetadataUrl, mcpAuthMetadataRouter } from "@modelcontextprotocol/sdk/server/auth/router.js";
import { InvalidTokenError } from "@modelcontextprotocol/sdk/server/auth/errors.js";
import type { OAuthMetadata } from "@modelcontextprotocol/sdk/shared/auth.js";
import type { OAuthTokenVerifier } from "@modelcontextprotocol/sdk/server/auth/provider.js";
import { createMcpServer } from "./mcp.js";
import { verifyWithKey } from "./oauth.js";
import type { Principal } from "./policy.js";
import type { Service } from "./service.js";

export interface ResourceServerOptions {
  /** Public URL of the MCP endpoint, e.g. http://localhost:9701/mcp (the token audience). */
  mcpUrl: URL;
  issuer: URL;
  oauthMetadata: OAuthMetadata;
  /** Defaults to the issuer's /jwks.json. */
  jwksUrl?: URL;
}

export function tokenVerifier(service: Service, o: ResourceServerOptions): OAuthTokenVerifier {
  const jwks = createRemoteJWKSet(o.jwksUrl ?? new URL("/jwks.json", o.issuer));
  return {
    async verifyAccessToken(token: string) {
      const info = await verifyWithKey(token, jwks as never, o.issuer, o.mcpUrl);
      const p = info.extra?.principal as Principal;
      const policy = service.engine.policy;
      if (!policy.roles[p.role]) throw new InvalidTokenError(`unknown role ${p.role}`);
      if (p.agent !== undefined) {
        const a = policy.agents[p.agent];
        if (!a) throw new InvalidTokenError(`unknown agent ${p.agent}`);
        if (!a.used_by_roles.includes(p.role)) throw new InvalidTokenError(`agent ${p.agent} may not act for role ${p.role}`);
      }
      return info;
    },
  };
}

export function createResourceApp(service: Service, o: ResourceServerOptions): express.Express {
  const app = express();
  app.use(express.json({ limit: "1mb" }));
  app.use(mcpAuthMetadataRouter({ oauthMetadata: o.oauthMetadata, resourceServerUrl: o.mcpUrl, resourceName: "governed-data-mcp" }));

  const auth = requireBearerAuth({
    verifier: tokenVerifier(service, o),
    resourceMetadataUrl: getOAuthProtectedResourceMetadataUrl(o.mcpUrl),
  });

  // Stateless: a fresh server and transport per request, bound to that request's principal.
  app.post(o.mcpUrl.pathname, auth, async (req, res) => {
    const principal = req.auth!.extra!.principal as Principal;
    const server = createMcpServer(service, () => principal, principal);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    res.on("close", () => {
      void transport.close();
      void server.close();
    });
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  });
  const notAllowed: express.RequestHandler = (_req, res) => {
    res.status(405).set("Allow", "POST").json({ jsonrpc: "2.0", error: { code: -32000, message: "Method not allowed" }, id: null });
  };
  app.get(o.mcpUrl.pathname, notAllowed);
  app.delete(o.mcpUrl.pathname, notAllowed);
  return app;
}
