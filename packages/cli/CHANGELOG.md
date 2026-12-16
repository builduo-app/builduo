# @builduo/cli

## 0.3.0

### Minor Changes

- 3f7d8bf: Pages. `page({ path, method?, handler: (c, ctx) => c.html(<Page />) })` serves public HTML routes at the app's URL, rendered with Hono's JSX, with the building blocks on `ctx` and no caller (pages are public). List them in `pages` on `AppBuilder.build`; the app's own paths (`/mcp`, `/api`, `/openapi.json`, `/doc`, `/.well-known`, `/oauth`, `/sign-in`, `/sign-out`, `/__…`) are refused. New apps get `src/pages.tsx` with a home page, `public/style.css` for the pages' look, and a "Pages" section in AGENTS.md (design direction kept in `DESIGN.md`). `builduo self-host` refuses static files in `public/` at the app's own paths before it changes anything.

## 0.2.0

### Minor Changes

- 7a94cb3: Apps can keep their data in Cloudflare D1 (SQLite) instead of Postgres, for self-hosting.
  `npm create builduo-app -- --database d1` writes the invoice template with a `sqliteTable` schema,
  its first migration and a D1 binding named `DB`. The framework reads that binding for `ctx.db`
  when there's no Postgres; an app declares `interface Register { database: "d1" }`, so `ctx.db` is
  typed for D1 and `ctx.vectors` (which needs pgvector) is a type error and throws. `builduo dev`
  applies `drizzle/` to a local D1; `builduo self-host` creates the D1 database, binds it and
  applies the migrations, and `--check` verifies them. `builduo deploy` refuses an app on D1: Builduo
  hosts Postgres apps only.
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

## 0.1.2

### Patch Changes

- fc7e6c0: The project guide (AGENTS.md) has a "Self-hosted apps" section for projects set up with
  `builduo self-host`: redeploying, sign-in and revoking people, what needs Builduo, secrets, logs
  and database migrations. The template README covers migrations and redeploying when self-hosted;
  the CLI README lists `builduo deploy` and links the self-hosting guide.

## 0.1.1

### Patch Changes

- a9746d7: Open-source release. The framework talks to Builduo only when connected (`BUILDUO_CONNECTED`
  or `features.builduo`): the admin channel, Builduo token trust, `ctx.oomol` and `ctx.notify`
  through Builduo are off by default. A runtime other than Workers can supply `ctx` building blocks
  (`BUILDUO_PLATFORM`), which `@builduo/node` uses. New packages: `@builduo/gateway` (OAuth for any
  OpenID Connect provider) and `@builduo/node`.
- Updated dependencies [a9746d7]
  - @builduo/gateway-auth@0.2.0
