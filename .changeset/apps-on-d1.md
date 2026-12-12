---
"@builduo/framework": minor
"@builduo/cli": minor
"create-builduo-app": minor
---

Apps can keep their data in Cloudflare D1 (SQLite) instead of Postgres, for self-hosting.
`npm create builduo-app -- --database d1` writes the invoice template with a `sqliteTable` schema,
its first migration and a D1 binding named `DB`. The framework reads that binding for `ctx.db`
when there's no Postgres; an app declares `interface Register { database: "d1" }`, so `ctx.db` is
typed for D1 and `ctx.vectors` (which needs pgvector) is a type error and throws. `builduo dev`
applies `drizzle/` to a local D1; `builduo self-host` creates the D1 database, binds it and
applies the migrations, and `--check` verifies them. `builduo deploy` refuses an app on D1: Builduo
hosts Postgres apps only.
