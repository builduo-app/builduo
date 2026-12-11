# A Builduo app

A custom MCP server: tools that people use from Claude, ChatGPT or any MCP client. Built with
Builduo, the open-source framework (Apache-2.0). Host it on
Builduo, or run it yourself on Cloudflare Workers or Node.

## Where things are

| | |
|---|---|
| `src/tools.ts` | your tools: one `tool({ name, description, input, handler })` each |
| `src/db/schema.ts` | Drizzle tables, when tools store data (`ctx.db`) |
| `src/app.config.ts` | which modules the app serves |
| `src/index.ts(x)` | the worker entry; you rarely edit it |
| `AGENTS.md` | the guide for coding agents (and people): `tool()`, `ctx`, rules |

## Develop

```bash
npm install
npx tsc --noEmit      # type-check after every change
npx builduo dev       # run locally with a test user; prints the MCP URL and an Inspector link
```

Local settings and secrets go in `.dev.vars` (see `.dev.vars.example`; never committed).

## Run it

- **On Builduo:** `npx builduo deploy`. Builduo handles sign-in, the database, secrets, email and logs.
- **On your own Cloudflare account:** `wrangler deploy`, with `@builduo/gateway` in front,
  configured for your OpenID Connect provider. Set the same `BUILDUO_GATEWAY_SECRET` on both.
- **On Node:** `@builduo/node` runs the same app with Postgres or a local PGlite database,
  disk or S3 storage and any model provider, behind the same gateway.

Either way, people reach the tools at `<your app URL>/mcp` through a gateway that signs who they
are; the app itself never handles OAuth.

License of the framework: Apache-2.0. This app's code is yours.
