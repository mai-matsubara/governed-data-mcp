# ADR 0005: Identity from OAuth tokens on HTTP, from configuration on stdio

## Decision

- **stdio** (a local process started by the client): the principal is fixed at startup from `GDM_SUBJECT`,
  looked up in `config/principals.yaml`. Whoever can start the process chooses who it runs as, as with any local tool.
- **HTTP**: the MCP endpoint is an OAuth 2.1 resource server. A local authorization server (built on the MCP SDK's
  router) handles dynamic client registration, authorization code with PKCE, and refresh tokens. Its sign-in page is
  a stand-in for a company identity provider: pick one of the example people. Access tokens are ES256 JWTs with
  `sub`, `role`, `attrs` and `aud` = the MCP URL.
- The resource server accepts a token only if the signature verifies against the issuer's JWKS and issuer,
  audience, expiry and `typ` match, and the role exists in the policy. The principal comes from the token alone.

## Why audience matters

A token obtained for another service must not work here (and this server never forwards the client's token
anywhere). The tests obtain a real token for a different resource and check that it is refused, alongside edited
claims, a foreign signing key, an expired token and an unknown role.

## Not covered

Real user authentication, consent screens per scope, token revocation lists, and key rotation. Swapping the local
server for a company IdP means pointing `GDM_AUTH_URL` at it and mapping its claims to `role` and `attrs`.
