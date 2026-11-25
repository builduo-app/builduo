# @buildee/node

Run a Buildee app on Node instead of Cloudflare Workers: the same app, unchanged, with Node
implementations behind `ctx`.

| | Node implementation |
|---|---|
| `ctx.db` | Postgres (`postgres://…`), or PGlite in a local folder (`pglite:./data/db`): Postgres compiled to WebAssembly, no server to run. Both run an app's Drizzle pg-core schema as it is. |
| `ctx.storage` | a folder on disk, or any S3-compatible bucket (AWS S3, Cloudflare R2, MinIO, Backblaze B2, …) |
| `ctx.ai` | any OpenAI-compatible API (OpenAI, Mistral, Groq, OpenRouter, Ollama, vLLM, …), or Anthropic (install `@anthropic-ai/sdk`) |
| `ctx.vectors` | pgvector in the database (works on PGlite too), or an in-memory index for small apps |
| `ctx.enqueue` | an in-process queue, with retries |

The app keeps the same identity contract: put `@buildee/gateway` (or any proxy that signs the
same headers) in front, pointing at your OpenID provider. The app never handles OAuth.

## Run

```bash
npm install @buildee/node
npx drizzle-kit push                     # create the tables (DATABASE_URL in drizzle.config.ts)
node --env-file=.env node_modules/.bin/buildee-node src/index.ts --port 8788
```

`.env`:

```bash
DATABASE_URL=pglite:./data/db              # or postgres://user:pass@host/db
STORAGE_DIR=./data/files                   # or S3_ENDPOINT, S3_BUCKET, S3_ACCESS_KEY_ID, S3_SECRET_ACCESS_KEY, S3_REGION
AI_PROVIDER=openai                         # or anthropic
AI_API_KEY=your-key-here
# AI_BASE_URL=http://localhost:11434/v1    # Ollama or another OpenAI-compatible server
# AI_MODEL=...  AI_EMBEDDING_MODEL=...
# With AI_PROVIDER=anthropic, embeddings come from AI_EMBEDDINGS_BASE_URL / AI_EMBEDDINGS_API_KEY
BUILDUO_GATEWAY_SECRET=the-secret-shared-with-your-gateway
```

Every variable is also in the app's env, so `ctx.secrets` reads your tools' own secrets from it.
Then run the gateway with `UPSTREAM_URL=http://127.0.0.1:8788`.

## From code

```ts
import { serve } from "@buildee/node";
import app from "./src/index.js";

await serve(app, {
  port: 8788,
  database: "pglite:./data/db",
  storage: { dir: "./data/files" },
  ai: { provider: "anthropic" },
  env: { BUILDUO_GATEWAY_SECRET: process.env.BUILDUO_GATEWAY_SECRET },
});
```

`createNodeApp(app, options)` gives you `fetch(request)` without a server (tests, your own HTTP
stack), plus `runScheduled(cron)` to run cron handlers from your own scheduler.

## What doesn't move

- `ctx.notify` sends email through Builduo; self-hosted, pass `notify` to `createNodeApp`
  or send mail from your tool with your own provider.
- `ctx.connections` uses the `connections` backend you pass to `createNodeApp` (any credential
  broker, for example your own OpenConnector through `openConnectorBackend`); without one it is
  undefined. `ctx.oomol` is only built when the app is connected to Builduo.

License: Apache-2.0
