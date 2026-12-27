# @builduo/framework

## 0.6.0

### Minor Changes

- a173505: Tools can have a `title` and `annotations` (`readOnlyHint`, `destructiveHint`, `openWorldHint`, `idempotentHint`), which the Claude and ChatGPT directories ask for.

## 0.4.0

### Minor Changes

- 3f7d8bf: Pages. `page({ path, method?, handler: (c, ctx) => c.html(<Page />) })` serves public HTML routes at the app's URL, rendered with Hono's JSX, with the building blocks on `ctx` and no caller (pages are public). List them in `pages` on `AppBuilder.build`; the app's own paths (`/mcp`, `/api`, `/openapi.json`, `/doc`, `/.well-known`, `/oauth`, `/sign-in`, `/sign-out`, `/__…`) are refused. New apps get `src/pages.tsx` with a home page, `public/style.css` for the pages' look, and a "Pages" section in AGENTS.md (design direction kept in `DESIGN.md`). `builduo self-host` refuses static files in `public/` at the app's own paths before it changes anything.

## 0.3.0

### Minor Changes

- 7a94cb3: Apps can keep their data in Cloudflare D1 (SQLite) instead of Postgres, for self-hosting.
  `npm create builduo-app -- --database d1` writes the invoice template with a `sqliteTable` schema,
  its first migration and a D1 binding named `DB`. The framework reads that binding for `ctx.db`
  when there's no Postgres; an app declares `interface Register { database: "d1" }`, so `ctx.db` is
  typed for D1 and `ctx.vectors` (which needs pgvector) is a type error and throws. `builduo dev`
  applies `drizzle/` to a local D1; `builduo self-host` creates the D1 database, binds it and
  applies the migrations, and `--check` verifies them. `builduo deploy` refuses an app on D1: Builduo
  hosts Postgres apps only.

### Patch Changes

- 7a94cb3: `builduo self-host` sets up the app's database. When the project has a Drizzle schema it asks for
  a Postgres database (`--database postgres|none`: Neon, Supabase, RDS or your own server) and how
  the worker reaches it (`--db-connection hyperdrive|direct`): through a Cloudflare Hyperdrive config
  bound as `HYPERDRIVE` (recommended), or a `DATABASE_URL` secret. The connection string is asked
  for without echo, or read from `BUILDUO_DATABASE_URL`; it's stored in Cloudflare only. With it the
  command applies the migrations in `drizzle/` (generating the first one if there are none) before
  deploying, and `--check` verifies the Hyperdrive config and binding. `builduo dev` gives a
  Hyperdrive binding the `DATABASE_URL` from `.dev.vars` locally.

  The framework reads a `HYPERDRIVE` binding for `ctx.db` (before `DATABASE_URL`), and exports
  `databaseUrl(env)`. The project guide and README describe the database choices when self-hosted.

## 0.2.0

### Minor Changes

- a9746d7: `ctx.connections`: call a connected service's own API through a broker-neutral interface.

  - `ctx.connections.service("github").get("/user/repos")` (and `post`, `put`, `patch`, `delete`,
    `request`). Paths are the provider's API paths; provider errors come back as `status`/`ok`;
    broker failures throw `ConnectionError` with a neutral `code` (`account_not_linked` with
    `linkUrl`, `not_connected`, `reconnect_needed`, `rate_limited`, `invalid_request`,
    `unavailable`). Account routing (the project's or the caller's own) is the same as `ctx.oomol`.
  - On Builduo it goes through OpenConnector's passthrough proxy (`openConnectorBackend`).
    Self-hosted, pass any backend as `connections` in the `BuilduoPlatform` hook.
  - New exports: `createConnections`, `ConnectionError`, `openConnectorBackend`,
    `createConnectionsFromEnv` and the `Connections*` types. `ctx.oomol` is unchanged.
  - `@builduo/node`: `createNodeApp({ connections })` sets that backend.

- a9746d7: `ctx.notify` and `ctx.oomol` for teams (Builduo 6.4 and 6.5).

  - `ctx.notify({ channel: "ops" }, message)` posts to a team channel set up in Builduo (a Slack
    channel or a webhook). Notifications to a person go by email or Slack, as they chose; the result
    has `via`.
  - `ctx.oomol` acts as the caller's own linked account for services the project sets to "each
    user's own account" (`OPEN_CONNECTOR_ACCOUNTS`). A caller without one gets a `ConnectorError`
    with code `account_not_linked` and a link; MCP tools report it as `ACCOUNT_NOT_LINKED`.
    New exports: `userConnectionName`, `parseAccountsConfig`, `ACCOUNT_NOT_LINKED`.

- a9746d7: Open-source release. The framework talks to Builduo only when connected (`BUILDUO_CONNECTED`
  or `features.builduo`): the admin channel, Builduo token trust, `ctx.oomol` and `ctx.notify`
  through Builduo are off by default. A runtime other than Workers can supply `ctx` building blocks
  (`BUILDUO_PLATFORM`), which `@builduo/node` uses. New packages: `@builduo/gateway` (OAuth for any
  OpenID Connect provider) and `@builduo/node`.
