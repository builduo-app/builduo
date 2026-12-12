# Self-hosting a Builduo app

No Builduo account needed, and no identity-provider account either: `@builduo/issuer` signs
people in by email link. You need a Cloudflare account (or, for the manual path, a machine that
runs Node 22+).

## The quick way: `builduo self-host`

In a Builduo Workers project (the invoice template is one):

```bash
npm create builduo-app@latest my-tools && cd my-tools
npx builduo self-host
```

It asks a few questions, explains each, and has a flag for every answer. The first two pick
where sign-in runs:

| | `--auth issuer` (built-in sign-in) | `--auth oidc` (your own provider) |
|---|---|---|
| `--layout single` (recommended) | app + gateway + sign-in in one worker | app + gateway in one worker |
| `--layout separate` | three workers: app, gateway, sign-in | two workers: app, gateway |

**single** is one worker and one deploy: the simplest, for one app and a small trusted team. The
command generates `src/worker.ts`, which sends sign-in paths (`/oauth/*`, `/sign-in*`, the
issuer's `/.well-known/*`) to the issuer and everything else through the gateway to your app, and
points `main` in `wrangler.jsonc` at it. `src/index.ts` is never edited.
**separate** keeps the signing key and the user table out of app code, survives a bad app
deploy, and can serve several apps; it writes `gateway/wrangler.jsonc` and `issuer/wrangler.jsonc`.

**The app's database.** When the project has a Drizzle schema (`src/db/schema.ts`), it asks
where the data lives (`--database postgres|none`) and how the worker reaches it:

| `--db-connection` | |
|---|---|
| `hyperdrive` (recommended) | a Cloudflare Hyperdrive config in front of the database, bound as `HYPERDRIVE`: pooled connections, faster queries from Workers |
| `direct` | the connection string as the worker's `DATABASE_URL` secret |

Any Postgres works: Neon (free tier, neon.com), Supabase, RDS or your own server; pgvector is
needed for `ctx.vectors`. Paste the connection string when asked (it isn't echoed), or set
`BUILDUO_DATABASE_URL` in the environment: it's never a flag, so it stays out of shell history. It
is stored in Cloudflare only (in the Hyperdrive config or the secret), never in the project. With
it the command applies the migrations in `drizzle/` (`drizzle-kit migrate`), generating the first
one if there are none.

**Or Cloudflare D1.** An app can keep its data in D1 (SQLite) instead, with no connection string
and nothing outside Cloudflare. That's decided when the app is created, because the schema is
written for it:

```bash
npm create builduo-app@latest my-tools -- --database d1
```

The schema uses `sqliteTable`, the migrations in `drizzle/` are committed, `builduo dev` applies
them to a local D1, and `builduo self-host` creates the D1 database, binds it as `DB` and applies
them (no database question: the schema decides). The trade-offs: no `ctx.vectors` (it needs
pgvector), no interactive transactions (`ctx.db.batch` instead), D1's size limit per database, and
Builduo can't host the app (`builduo deploy` refuses it). Moving it to Postgres later means
rewriting the schema with `pgTable` and moving the data.

Then it shows the steps (create the D1 database for sign-in and the app's database or Hyperdrive config, apply
migrations, set the secrets, deploy), asks once, and runs them. For CI:

```bash
BUILDUO_DATABASE_URL="$DATABASE_URL" npx builduo self-host --layout single --auth issuer \
  --allowed-domains acme.com --mail-from sign-in@acme.com \
  --database postgres --db-connection hyperdrive --yes
```

- **Who may sign in:** `--allowed-domains` and/or `--allowed-emails`, or `--open-sign-up` for
  anyone. Sign-in links are sent with Cloudflare Email Service: the `--mail-from` domain must be
  onboarded (dashboard → Email Service).
- **The sign-in URL is permanent in practice.** Tokens carry it, so changing it signs everyone
  out, and another provider can only import your users under it. Without `--app-url` (single) or
  `--issuer-url` (separate) it is a `workers.dev` address; a custom domain you control is safer.
  Re-runs refuse to change it, or the layout, without `--force`.
- **Re-running** proposes the recorded answers (`builduo.self-host.json`, no secrets), creates
  nothing new and sets only missing secrets. Give it the connection string again (asked, or
  `BUILDUO_DATABASE_URL`) to apply new migrations before the deploy; press Enter to skip.
  `npx builduo self-host --check` verifies the deployment, the Hyperdrive config and binding included.
- **Locally with Hyperdrive:** `builduo dev` stands in the `DATABASE_URL` from `.dev.vars` for the
  `HYPERDRIVE` binding. To point Hyperdrive at another database later:
  `npx wrangler hyperdrive update <id> --connection-string=…` (the id is in `builduo.self-host.json`).
- **People:** `npx builduo issuer users` lists who signed in; `npx builduo issuer revoke <email>`
  blocks someone and ends their sessions. Access tokens already issued work until they expire (an
  hour at most); for an instant cut-off also remove them from `ALLOWED_EMAILS`/`ALLOWED_EMAIL_DOMAINS`.
- **Your own provider** (`--auth oidc --issuer-url …`): the command prints what to set in the
  provider's console (the token audience, and dynamic client registration or a client per MCP client).

Then connect an MCP client to the URL it prints (`…/mcp`), as in step 4 below. Node apps aren't
supported by the command yet: follow the manual steps.

## The manual way

### 1. The app

```bash
npm create builduo-app@latest my-tools && cd my-tools
openssl rand -hex 32     # the gateway secret: shared by the gateway and the app
```

### 2a. On Cloudflare Workers

```bash
npx wrangler secret put BUILDUO_GATEWAY_SECRET   # the value from above
npx wrangler secret put DATABASE_URL             # when tools use ctx.db (any Postgres)
npx drizzle-kit push                             # create the tables
npx wrangler deploy
```

For `ctx.storage`, `ctx.ai` and `ctx.enqueue`, add an R2 bucket (`R2_BUCKET`), Workers AI
(`AI`) and a queue to `wrangler.jsonc`; the starter template's `wrangler.jsonc` shows them.

### 2b. On Node

```bash
npm install @builduo/node
DATABASE_URL=pglite:./data/db npx drizzle-kit push
node --env-file=.env node_modules/.bin/builduo-node src/index.ts --port 8788
```

See `@builduo/node`'s README for storage (disk or S3), models (OpenAI-compatible or Anthropic)
and vectors.

### 3. The gateway

Deploy `@builduo/gateway` (its README has the `wrangler.jsonc`) with:

- `OIDC_ISSUER`: your provider's issuer (or a `@builduo/issuer` worker: its README has the
  `wrangler.jsonc`);
- `PUBLIC_URL`: where people reach the app, e.g. `https://tools.example.com`;
- `APP`: a service binding to the worker from 2a, or `UPSTREAM_URL` for the Node server from 2b;
- `BUILDUO_GATEWAY_SECRET`: the same secret as the app;
- optionally `ALLOWED_EMAILS` / `ALLOWED_EMAIL_DOMAINS` to limit who may call.

In your provider, let the MCP client sign in (register it, or allow dynamic client
registration) and give access tokens your `PUBLIC_URL` as their audience.

### 4. Call it

Open the MCP Inspector (`npx @modelcontextprotocol/inspector`), connect to
`https://tools.example.com/mcp`, sign in through your provider and call a tool. Claude and
ChatGPT connect the same way.

## What the gateway guarantees

The app trusts only headers signed with its secret. The gateway removes the client's
`Authorization`, cookies and any `X-Builduo-*` header before signing, so a client can't claim to
be someone else, and `/__*` paths are never reachable from outside. The header names keep their
`X-Builduo-` prefix: they are one contract shared by the hosted and self-hosted gateways.
