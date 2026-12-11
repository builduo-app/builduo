# Leaving Builduo

Every app hosted on Builduo is a Builduo app: your code, on an open framework. This is what moves
where when you take it elsewhere.

| On Builduo | Elsewhere |
|---|---|
| Code | Export from the dashboard (zip, or a GitHub repository with the revision history), or `builduo pull`. |
| Database (Neon Postgres) | Not in the export yet: a database dump in the export is planned. Until then, ask Builduo for one. Restore it into any Postgres (`psql < dump.sql`), or into PGlite for `@builduo/node`. |
| Stored files (`ctx.storage`) | Not in the export yet (planned, with the database). Put them in an R2 or S3 bucket, or a folder for `@builduo/node`. |
| Sign-in, access rules | `@builduo/gateway` with your own OpenID Connect provider; `ALLOWED_EMAILS` / `ALLOWED_EMAIL_DOMAINS` for access. People's ids change, because they now come from your provider: rows keyed by `userId` need mapping to the new ids. |
| Secrets | Set them again: `wrangler secret put`, or env vars for `@builduo/node`. |
| Hosting | `wrangler deploy` on your Cloudflare account, or `@builduo/node` on any server. |
| `ctx.ai` (Workers AI) | Workers AI on your account, or any OpenAI-compatible provider or Anthropic on Node. |
| `ctx.vectors` (pgvector) | Comes with the database dump. |
| `ctx.enqueue` | A Cloudflare queue on your account, or the in-process queue in `@builduo/node`. |
| Scheduled runs | A cron trigger in `wrangler.jsonc`, or your own scheduler calling `runScheduled`. |
| `ctx.notify` (Builduo's mail) | Your own mail provider (pass `notify` to `@builduo/node`, or send from the tool). |
| `ctx.connections` (connected accounts) | Pass your own backend as `connections` to `@builduo/node` (or the `BuilduoPlatform` hook): your own OpenConnector through `openConnectorBackend`, or any code that calls the provider with your credentials. Tool code using `ctx.connections` doesn't change. `ctx.oomol` is undefined off Builduo. See the README's connected accounts section. |
| Tool-call logs | `LOG_TOOL_CALLS=true` on the gateway, or its `onToolCalls` hook to your own store. |

Rough effort for a typical app: an hour or two for hosting, database and secrets once you have
the data; more if tools use connected accounts or store data per person.
