# @builduo/issuer

Sign-in for a self-hosted Builduo app, with no identity-provider account: a small OAuth 2.1
authorization server and OpenID provider on Cloudflare Workers and D1. People sign in with a
single-use email link, or with Google if you add a client. It issues ES256 JWT access tokens that
[`@builduo/gateway`](../gateway) verifies like any other provider's: point the gateway's
`OIDC_ISSUER` at it and nothing else changes.

```
MCP client ──OAuth──▶ @builduo/issuer ──email link──▶ the person's inbox
     │                      │
     │                 JWKS (public keys)
     │                      ▼
     └──Bearer JWT──▶ @builduo/gateway ──signed X-Builduo-User-* headers──▶ Builduo app
```

It is deliberately narrow: two sign-in methods, an allowlist, and the endpoints MCP clients and
Builduo frontends need. Teams that need SSO, passwords, MFA policies or user-management screens
should use a full identity server (Keycloak, Zitadel, Okta, …) with the gateway instead.

## Set it up

```bash
npx builduo self-host     # in your Builduo Workers project: writes the config, creates D1, deploys
```

See `oss/docs/self-hosting.md` for the two layouts (one worker, or separate workers). By hand:
copy `wrangler.example.jsonc`, create the database (`wrangler d1 create`), apply
`migrations/` (`wrangler d1 migrations apply ISSUER_DB --remote`), set the key
(`npx builduo issuer keygen | wrangler secret put ISSUER_SIGNING_KEY`) and deploy.

## Endpoints

| Path | |
|---|---|
| `GET /.well-known/openid-configuration`, `/.well-known/oauth-authorization-server` | discovery (same content) |
| `GET /.well-known/jwks.json` | current and previous public keys |
| `POST /oauth/register` | dynamic client registration, public clients only |
| `GET /oauth/authorize`, `POST /oauth/authorize` | authorization code + PKCE S256; sign-in, then consent |
| `POST /oauth/token` | `authorization_code` and `refresh_token` |
| `POST /oauth/revoke` | revokes a refresh token and its grant |
| `GET`/`POST /sign-in`, `GET /sign-in/verify`, `GET /sign-out` | the email link and the browser session |
| `GET /sign-out?post_logout_redirect_uri=<url>` | signs out, then returns to that page if its origin is in `RESOURCES` or `CORS_ORIGINS` |
| `POST /sign-in/password` | the demo account's password, when one is set up |
| `POST /sign-in/google`, `GET /sign-in/google/callback` | Google sign-in, when it is set up |

No implicit or password grant, client credentials, device flow, introspection or `userinfo`.

## Settings

| Variable | |
|---|---|
| `ISSUER_URL` | required: the public URL, exactly as tokens carry it in `iss` (no trailing slash). Changing it signs everyone out |
| `ISSUER_SIGNING_KEY` | required secret: private ES256 JWK (`npx builduo issuer keygen`) |
| `ISSUER_SIGNING_KEY_PREVIOUS` | optional secret: the previous key, published for verification only |
| `RESOURCES` | required: comma-separated app URLs tokens may be issued for (each token's `aud`) |
| `ALLOWED_EMAILS`, `ALLOWED_EMAIL_DOMAINS` | who may sign in; one is required unless `OPEN_SIGN_UP=true` |
| `OPEN_SIGN_UP` | `true` lets any email address sign in |
| `SCOPES` | extra scopes beyond `openid email offline_access mcp:tools` |
| `CORS_ORIGINS` | browser origins allowed to call `/oauth/token` and `/oauth/revoke` |
| `APP_NAME` | shown on the sign-in and consent pages; defaults to the first resource's host |
| `MAIL_FROM` | the sender of sign-in links |
| `ACCESS_TOKEN_TTL`, `REFRESH_TOKEN_TTL` | seconds; defaults 3600 and 2592000 |
| `DEV_LOG_LINKS` | `true` logs links instead of sending them; only with a localhost `ISSUER_URL` |
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` | optional: also offer "Sign in with Google". Set the second as a secret |
| `DEMO_EMAIL`, `DEMO_PASSWORD` | optional: one account that signs in with a password. Set the second as a secret |
| `ISSUER_DB` | D1 binding: the issuer's own database |
| `MAIL` | Cloudflare Email Sending binding (`send_email`) |

The issuer refuses to start (500 with the reason) without a key, resources or an allowlist, with
`DEV_LOG_LINKS` on a public URL, with no way to send mail, or with a `csp` that sets `frame-ancestors`.

**Google sign-in:** in the Google Cloud console, create an OAuth client of type *Web application* with
`<ISSUER_URL>/sign-in/google/callback` as its redirect URI, and set `GOOGLE_CLIENT_ID` and the
`GOOGLE_CLIENT_SECRET` secret. The same allowlist applies, and one address is one person whichever way
they sign in. So only addresses Google hosts are accepted (Gmail and Google Workspace); anyone else is
asked to use an email link. Upgrading from 0.1? Apply the new migration first.

**Demo account:** app directories such as ChatGPT's review an app with an account that needs no email. Set
`DEMO_EMAIL` and a generated `DEMO_PASSWORD` of at least 20 characters. When someone types that address in
the sign-in form, they are asked for the password instead of being sent a link; nobody else sees it. The
account needs no place on the allowlist, and each address may try 10 passwords an hour. Give it sample data
only, and remove both settings when no review needs it.

**Another mail provider:** build the worker with `createIssuerWorker({ sendMail })` from
`@builduo/issuer/worker`; `sendMail` receives the recipient, subject, text, HTML and the link.

## Custom pages

Replace any page, or the sign-in email, with the `pages` option of `createIssuerWorker` (or
`createIssuer`). Each page gets a view object and returns a full HTML document:

```ts
import { createIssuerWorker } from '@builduo/issuer/worker';
import { defaultPages, esc, layout, STYLE, type SignInView } from '@builduo/issuer';

export default createIssuerWorker({
	pages: {
		signIn: (v: SignInView) => `<!doctype html><html><head><title>Sign in</title>
<style>${STYLE} .logo{height:32px}</style></head><body>
<img class="logo" src="https://cdn.acme.example/logo.svg" alt="${esc(v.appName)}">
<form method="post" action="/sign-in">
<input type="hidden" name="csrf" value="${esc(v.csrf)}">
${v.requestId ? `<input type="hidden" name="request" value="${esc(v.requestId)}">` : ''}
<input name="email" type="email" required value="${esc(v.email ?? '')}">
${v.error ? `<p>${esc(v.error)}</p>` : ''}
<button>Email me a link</button></form></body></html>`,
		// Reuse the default look, change the words
		checkInbox: (v) => layout(`Check your inbox · ${v.appName}`, `<h1>Link sent to ${esc(v.email)}</h1>`),
		mail: (v) => ({ ...defaultPages.mail(v), subject: `Your ${v.appName} sign-in link` }),
	},
	csp: "default-src 'none'; style-src 'unsafe-inline'; img-src https://cdn.acme.example; base-uri 'none'",
});
```

| Page | View | Must post |
|---|---|---|
| `signIn` | `SignInView` | `/sign-in`: `csrf`, `request` (only when `requestId` is set), `email`. When `google` is set, also a form to `/sign-in/google`: `csrf`, `request` |
| `password` | `PasswordView` | `/sign-in/password`: `csrf`, `request` (only when `requestId` is set), `password` |
| `checkInbox` | `CheckInboxView` | (nothing; shown whether or not the address has access, so say nothing either way) |
| `consent` | `ConsentView` | `/oauth/authorize`: `csrf`, `request` (= `requestId`), `decision` = `allow` or `deny` |
| `message` | `MessageView` | (nothing; every error and "signed in / out" page) |
| `mail` | `MailView` | returns `{ subject, text, html }`; the link handed to `sendMail` is always the real one |

- **Escape every view value with `esc`.** They come from requests and from client registrations
  (a self-registered client picks its own name); an unescaped value is an XSS hole.
- On the consent page, say a `clientKind: 'dcr'` client is unverified: it named itself.
- The issuer keeps the status codes and the security headers: `Cache-Control: no-store`,
  `X-Frame-Options: DENY`, and the Content-Security-Policy. `csp` replaces the default policy
  (`default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'`) and the issuer always adds
  `frame-ancestors 'none'`; a `csp` that sets `frame-ancestors` stops the issuer from starting.

**Key rotation:** set the current key as `ISSUER_SIGNING_KEY_PREVIOUS`, a new one as
`ISSUER_SIGNING_KEY`, and remove the previous one after an hour (the longest access-token life).

**Same worker as the gateway:** route `isIssuerPath(pathname)` to the issuer and give the gateway
`createGatewayWorker({ jwks: (env) => publicJwks(env) })`, so it never fetches its own JWKS.
`builduo self-host --layout single` generates exactly this.

## Tokens and people

- Access tokens: ES256 JWTs with `iss`, `aud` (one resource), `sub`, `email`,
  `email_verified: true`, `scope`, `client_id`, `iat`, `exp`, `jti`; one hour.
- Refresh tokens: opaque, rotated on every use, 30 days sliding. Presenting a spent one revokes
  the whole grant.
- A person's id is `usr_` + 26 base32 characters, the same at every app this issuer serves.
- `npx builduo issuer revoke <email>` blocks someone and deletes their sessions and refresh
  tokens. Access tokens already issued keep working until they expire; the gateway's
  `ALLOWED_EMAILS` is the instant cut-off.
- **When someone deletes their account**, your app can have the issuer forget them: their address,
  sign-ins and connected applications. Bind the issuer's `accounts` entrypoint, which only a service
  binding can reach, and call it from your server:

  ```jsonc
  "services": [{ "binding": "ACCOUNTS", "service": "my-issuer", "entrypoint": "accounts" }]
  ```
  ```ts
  await env.ACCOUNTS.fetch(`https://issuer/users/${userId}`, { method: 'DELETE' }); // 204
  ```

  Access tokens already issued work until they expire, so your app should refuse that id for an hour.
  Signing in again makes a new person with a new id. Someone blocked stays blocked. A worker of your
  own also needs `export { accounts } from '@builduo/issuer/worker'`.

## The rules it relies on, and their tests

Each rule from OAuth 2.1, RFC 8707, RFC 7591, RFC 9728 and the MCP authorization spec that the
issuer depends on, with the test that covers it (`test/issuer.test.ts` unless noted).

| Rule | Source | Test |
|---|---|---|
| PKCE required, `S256` only | OAuth 2.1 §4.1.1, MCP auth | authorize request rules › redirects `{"code_challenge_method":"plain"}` / missing challenge |
| `code_verifier` must match the challenge | OAuth 2.1 §4.1.3 | token endpoint › refuses a wrong verifier … |
| Redirect URIs match exactly (loopback: any port) | OAuth 2.1 §2.3.1, RFC 8252 §7.3 | authorize request rules › error page for an unregistered redirect URI; accepts a loopback redirect on any port |
| No redirect to an unverified redirect URI on error | OAuth 2.1 §4.1.2.1 | authorize request rules › shows an error page (no redirect) |
| Codes are single-use and short-lived; a replay revokes what it produced | OAuth 2.1 §4.1.2, §4.1.3 | token endpoint › refuses … an expired code; revokes what a code produced when the code is replayed |
| Code bound to client, redirect URI and resource | OAuth 2.1 §4.1.3, RFC 8707 | token endpoint › refuses … another client, a wrong redirect URI or resource |
| Refresh tokens for public clients rotate; reuse revokes the grant | OAuth 2.1 §4.3.1 | token endpoint › rotates refresh tokens, and revokes the grant when a spent one is reused |
| A refresh can't widen scopes | OAuth 2.1 §4.3.1 | token endpoint › lets a refresh narrow scopes but never widen them |
| `resource` names the audience; tokens work only there | RFC 8707 §2, MCP auth | authorize request rules › redirects `resource` … `invalid_target`; `self-host.test.ts` › refuses a token the same issuer minted for another app |
| `iss` in authorization responses | RFC 9207 | authorization code flow › remembers consent … (`iss` checked) |
| Registration: public clients, allowed redirect schemes only | RFC 7591 §2, §3.2.2 | dynamic client registration › refuses … |
| Client ID Metadata Documents: `client_id` equals the URL, no private hosts, size limit | MCP auth (CIMD) | Client ID Metadata Documents › refuses …; never fetches from loopback or IP-literal hosts |
| Revocation answers 200 for any token | RFC 7009 §2.2 | token endpoint › revocation ends the grant |
| Discovery advertises what MCP clients need | RFC 8414, MCP auth | discovery and keys › publishes OpenID and RFC 8414 metadata |
| The resource's metadata names this issuer | RFC 9728 | `self-host.test.ts`, `single-layout.test.ts` (`authorization_servers`) |
| Consent shows the client and isn't forgeable cross-site | OAuth 2.1 §7.4 (CSRF) | authorization code flow › marks a self-registered client as unverified; refuses a consent post without the session CSRF value |
| A sign-in link works once, for 15 minutes, in the browser that asked | this package | sign-in abuse cases › uses a link once …; doesn't sign in another browser … |
| Disallowed addresses get the same answer and no mail; rate limits | this package | sign-in abuse cases › gives a disallowed address the same answer …; allows 5 links per address … |
| The demo password opens one account only, is rate limited and never sent by email | this package | `demo.test.ts` |
| Custom pages can't be framed or cached, and keep their status codes | this package | custom pages › runs the whole flow on custom pages …; sends a custom csp …; refusing to start › with a csp that sets frame-ancestors |

License: Apache-2.0
