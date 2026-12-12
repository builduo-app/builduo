---
"@builduo/cli": minor
"@builduo/framework": patch
"create-builduo-app": patch
---

`builduo self-host` sets up the app's database. When the project has a Drizzle schema it asks for
a Postgres database (`--database postgres|none`: Neon, Supabase, RDS or your own server) and how
the worker reaches it (`--db-connection hyperdrive|direct`): through a Cloudflare Hyperdrive config
bound as `HYPERDRIVE` (recommended), or a `DATABASE_URL` secret. The connection string is asked
for without echo, or read from `BUILDUO_DATABASE_URL`; it's stored in Cloudflare only. With it the
command applies the migrations in `drizzle/` (generating the first one if there are none) before
deploying, and `--check` verifies the Hyperdrive config and binding. `builduo dev` gives a
Hyperdrive binding the `DATABASE_URL` from `.dev.vars` locally.

The framework reads a `HYPERDRIVE` binding for `ctx.db` (before `DATABASE_URL`), and exports
`databaseUrl(env)`. The project guide and README describe the database choices when self-hosted.
