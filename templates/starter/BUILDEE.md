# Buildee

Modular Cloudflare Worker application built with Hono, Drizzle ORM, and a custom service framework. Exposes services via REST API, MCP tools, cron schedules, and queues through a unified module/service architecture.

## Tech Stack

- **Runtime:** Cloudflare Workers (Wrangler, `nodejs_compat_v2`)
- **Framework:** Hono (with `@hono/zod-openapi` for typed routes)
- **Database:** PostgreSQL via `drizzle-orm/postgres-js` (Neon/Supabase-style connection string)
- **Auth:** `better-auth` with Google/GitHub OAuth + bearer token plugin
- **Validation:** Zod v4
- **Build:** Vite + `@cloudflare/vite-plugin`
- **Test:** Vitest (`pnpm test` runs `vitest --run`)
- **Package Manager:** pnpm
- **JSX:** Hono JSX (`jsxImportSource: "hono/jsx"`)

## Cloudflare Bindings

Defined in `wrangler.jsonc`, typed via `CloudflareBindings` in `worker-configuration.d.ts`:

- `R2_BUCKET` — R2 storage
- `TASK_QUEUE` — Queue producer/consumer
- `AI` — Workers AI
- `ORCHESTRATOR` — Durable Object (`AIOrchestratorDO`)
- `WS_SERVICES` — Durable Object (`WebSocketServiceDO`)
- `DATABASE_URL`, `BETTER_AUTH_URL`, `BETTER_AUTH_SECRET` — auth/db config
- `GOOGLE_CLIENT_ID/SECRET`, `GITHUB_CLIENT_ID/SECRET` — OAuth providers

## Architecture

### Module System

Modules live in `src/modules/<name>/` with this structure:

```
src/modules/<name>/
├── module.config.ts    # defineModule() — registers services
├── schemas/
│   └── db.ts           # Drizzle pgTable definitions
└── services/
    └── <service>.ts    # defineService() — individual service handlers
```

Modules are registered in `src/app.config.ts` in the `modules` array.

### Application Configuration (`src/app.config.ts`)

The single file that defines what the application does. Machine-editable by the main app.

```ts
{
  name: "buildee",
  modules: [ ... ],           // Which modules to register
  orchestrator: {
    systemPrompt: "...",      // AI system prompt
    model: "...",             // Workers AI model
    maxToolRounds: 10,        // Max tool-call loops
  },
  features: {
    mcp: true,                // /mcp endpoint
    externalApi: true,        // /api/external/* routes
    chat: true,               // /chat WebSocket endpoint
    auth: true,               // /api/auth/* + login/signup pages
  },
}
```

The runtime (`src/index.tsx`) reads this config and wires everything up. It should rarely need direct edits.

### Service Definitions

Every service uses `defineService()` from `@buildee/framework` with:

- `inputSchema` / `outputSchema` — Zod schemas
- `exposure` — declares how the service is exposed:
  - `api` — REST endpoint (path, method, auth, permission, tags)
  - `mcp` — MCP tool (name, description)
  - `schedule` — cron trigger
  - `queue` — queue worker (name, batchSize, retries)
- `handler(ctx, input)` — receives `ServiceContext` and validated input
- `websocket` — optional WebSocket lifecycle callbacks

### ServiceContext

Injected into every handler:

```ts
{ db, r2, ai, env, user?, waitUntil, enqueue }
```

- `db` — DrizzleClient (PostgresJsDatabase)
- `r2` — R2Bucket
- `ai` — Workers AI binding
- `env` — full CloudflareBindings
- `user` — AuthUser (when authenticated)
- `enqueue(queueName, payload)` — send to a named queue

### Framework Components (`@buildee/framework`)

- `ModuleRegistry` — registers modules, provides getters by exposure type
- `ApiRouter` — builds OpenAPIHono routes from registry with auth + RBAC middleware
- `McpServerAdapter` — exposes MCP tools via `@modelcontextprotocol/sdk`
- `Scheduler` — matches cron triggers to scheduled services
- `QueueWorker` — routes queue batches to registered handlers
- `AuthMiddleware` — better-auth session enforcement
- `RbacMiddleware` — permission checks via `PermissionResolver` interface
- `TransportLayer` — HTTP/WebSocket transport abstraction
- `AIOrchestratorDO` — Durable Object for AI tool orchestration
- `WebSocketServiceDO` — generic Durable Object for WebSocket services

### Auth Flow

- Session auth via `better-auth` at `/api/auth/**`
- MCP endpoint (`/mcp`) uses Bearer token auth (OAuth 2 / RFC 9728)
- External API (`/api/external/*`) uses JWKS-verified JWTs
- RBAC permissions follow `module:action` format (e.g. `rbac:manage-roles`)

### Error Handling

- `ValidationError` — structured Zod validation errors (400)
- `ServiceError` — typed errors with code + statusCode (e.g. 409 for conflicts)
- Framework catches and serializes both in API responses

## Commands

```bash
pnpm dev                          # wrangler dev on port 5173
pnpm test                         # vitest --run
pnpm run deploy                   # build + wrangler deploy
pnpm run cf-typegen               # regenerate worker-configuration.d.ts
pnpm run scaffold:module <name>   # scaffold a new module
pnpm run scaffold:service <module> <service> [--method GET|POST|...] [--mcp] [--cron "..."] [--queue <name>] [--ws]
```

## Conventions

- Use `.js` extensions in all imports (TypeScript with ESM resolution)
- Services are one-per-file in `services/` directories
- DB schemas use Drizzle `pgTable` with UUIDs, timestamps (`created_at`, `updated_at`)
- Permission strings: `module:action` format, lowercase with hyphens
- Module/service names: lowercase with hyphens (validated by scaffold scripts)
- Auth defaults to `true` on API routes — set `auth: false` to make public
- Tests are colocated (e.g. `create-role.test.ts` next to `create-role.ts`)
