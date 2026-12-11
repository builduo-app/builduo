# @builduo/gateway

OAuth in front of an MCP server, against any OpenID Connect provider that issues JWT access
tokens (Auth0, Okta, Keycloak, Microsoft Entra ID, Zitadel with JWT tokens, …), or
[`@builduo/issuer`](../issuer) when you have none. It is the same gateway logic Builduo runs for
the apps it hosts, packaged to self-host. `npx builduo self-host` sets both up for you.

Google sign-in doesn't work directly: Google's access tokens are opaque, not JWTs, so the
gateway can't verify them. Use a provider that federates Google sign-in and issues its own JWTs.

```
MCP client ──OAuth──▶ your OIDC provider
     │
     └──Bearer token──▶ @builduo/gateway ──signed identity headers──▶ your Builduo app
```

On the app's MCP path (`/mcp`) the gateway:

1. serves the app's OAuth protected-resource metadata (RFC 9728), pointing clients at your provider;
2. verifies the access token (RS256 or ES256, issuer, audience, expiry, optional scope) against
   the provider's keys, found through OpenID discovery;
3. checks optional access lists (emails, email domains, subjects);
4. removes `Authorization`, cookies and any `X-Builduo-*` header the client sent, and adds the
   caller's identity in `X-Builduo-User-*` headers signed with a secret shared with the app.

The app (via `@builduo/framework`, or `@builduo/gateway-auth` for other servers) verifies the
signature and never sees a token. Other paths pass through without client-sent `X-Builduo-*`
headers; `/__*` paths are never forwarded. The header names keep their original `X-Builduo-`
prefix: it is the contract both the hosted and the self-hosted gateway sign.

On the API path (`/api`) the gateway does the same checks (token, access lists, scopes) for the
app's HTTP routes, for a frontend you write yourself. It reads the route table from the app's
`/openapi.json`, so it knows each route's scopes and which routes are `public` (no sign-in). It
answers CORS preflights for `CORS_ORIGINS` only. `/api/external` is reserved for Builduo.
## Deploy on Cloudflare

```bash
npm install @builduo/gateway
cp node_modules/@builduo/gateway/wrangler.example.jsonc wrangler.jsonc   # fill in the placeholders
openssl rand -hex 32                                                    # the shared secret
wrangler secret put BUILDUO_GATEWAY_SECRET                              # here and on the app
wrangler deploy
```

In your provider, register the MCP client (or allow dynamic client registration) and make
access tokens carry your app's URL (`PUBLIC_URL`, or `OIDC_AUDIENCE`) as their audience.

## Settings

| Variable | |
|---|---|
| `OIDC_ISSUER` | required: the issuer, exactly as in the tokens |
| `BUILDUO_GATEWAY_SECRET` | required secret (32+ characters), shared with the app |
| `APP` / `UPSTREAM_URL` | the app: a service binding, or a URL (e.g. an `@builduo/node` server) |
| `PUBLIC_URL` | the app's public URL; defaults to the request origin |
| `OIDC_AUDIENCE` | the `aud` tokens must carry; defaults to `PUBLIC_URL` |
| `OIDC_JWKS_URL` | skips OpenID discovery |
| `OIDC_REQUIRED_SCOPE` | a scope every token must carry |
| `MCP_PATH` | defaults to `/mcp` |
| `API_PATH` | where the app's HTTP routes live; defaults to `/api` |
| `CORS_ORIGINS` | comma-separated browser origins allowed to call the API: exact origins such as `https://app.example.com`, or `http://localhost:*` for development. Never `*`; no cookies |
| `TENANT` | the data scope the app sees (`ctx.tenant.id`); defaults to `default` |
| `ALLOWED_EMAILS`, `ALLOWED_EMAIL_DOMAINS`, `ALLOWED_SUBJECTS` | comma-separated; empty means anyone your provider signs in. Emails count only when the token doesn't say `email_verified: false` |
| `TOOL_SCOPES` | JSON map of tool name to the scopes it needs, e.g. `{"approve_invoice":["invoices:write"]}` (what `tool({ scopes })` declares). A call outside the token's scopes gets `403 insufficient_scope`; `tools/list` hides it. Unlisted tools need no scope. The framework also checks the signed scopes itself |
| `LOG_TOOL_CALLS` | `true` logs one JSON line per tool call (tool, status, caller, timing; no inputs) |

## Build your own deployment

`createGateway()` is the same logic with hooks: `resolveApp` (several apps, routing),
`admit` (rate limits, custom access rules), `blockToolCalls` (refuse tool calls for a while, such as
a usage limit reached, while `tools/list` keeps working) and `onToolCalls` (storing call records).

The provider's keys come from `jwksUrl` (a URL, or a function that looks it up) or, for a provider
in the same worker, from `jwks`: a key set or a function returning one, so the gateway never
fetches its own JWKS. Set exactly one. The env-configured worker takes the same through
`createGatewayWorker({ jwks: (env) => … })`; the single layout of `builduo self-host` passes
`publicJwks` from `@builduo/issuer/worker`.

License: Apache-2.0
