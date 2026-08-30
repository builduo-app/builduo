# {{app_name}}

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

Defined in `wrangler.jsonc`, typed via `CloudflareBindings` in `worker-configuration.d.ts`.
Run `pnpm run cf-typegen` after editing `wrangler.jsonc` to regenerate the type file.

- `R2_BUCKET` — R2 storage
- `TASK_QUEUE` — Queue producer/consumer
- `AI` — Workers AI
- `BROWSER` — Browser Rendering (Playwright / Stagehand)
- `ASSETS` — Static assets served from `./public`
- `WORKER` — Self-referential service binding (name must match wrangler `"name"` field)
- `ORCHESTRATOR` — Durable Object (`AIOrchestratorDO`)
- `WS_SERVICES` — Durable Object (`WebSocketServiceDO`)

Secrets and env vars for local dev go in `.dev.vars` (see `.dev.vars.example`), NOT in `wrangler.jsonc`:

- `DATABASE_URL` — PostgreSQL connection string
- `WORKER_NAME` — must match wrangler `"name"`, used for queue dispatch routing
- `BETTER_AUTH_URL`, `BETTER_AUTH_SECRET` — auth config
- `SOCIAL_GOOGLE_ENABLED`, `GOOGLE_CLIENT_ID/SECRET` — Google OAuth (only active when enabled + credentials set)
- `SOCIAL_GITHUB_ENABLED`, `GITHUB_CLIENT_ID/SECRET` — GitHub OAuth (same)
- `JWKS_URL`, `JWKS_ISSUER`, `JWKS_AUDIENCE` — external JWT verification
- `PASSWORD_PUBLIC_KEY`, `PASSWORD_PRIVATE_KEY` — RSA-OAEP password encryption
- `SMTP_HOST`, `SMTP_PORT`, `SMTP_USERNAME`, `SMTP_PASSWORD` — email
- `OPEN_CONNECTOR_URL` — Base URL of the OpenConnector instance (set automatically by Builduo on deploy)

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

**Important:** When a module has DB tables (`schemas/db.ts`), you must also re-export them in `src/db/schema.ts`:

```ts
export * from "../modules/<name>/schemas/db.js";
```

This is the single entry point for `drizzle-kit` (configured in `drizzle.config.ts`). The `repo:install` script does this automatically, but `scaffold:module` does NOT — you must add the line manually.

### Application Configuration (`src/app.config.ts`)

The single file that defines what the application does. Machine-editable by the main app.

```ts
{
  name: "{{app_name}}",
  modules: [ ... ],           // Which modules to register
  orchestrator: {
    systemPrompt: "...",      // AI system prompt
    model: "...",             // Workers AI model
    maxToolRounds: 10,        // Max tool-call loops
  },
  features: {
    mcp: true,                // /mcp endpoint
    mcpTools: ["tool_a", "tool_b"],  // Allowlist — only these tools exposed to orchestrator + /mcp. Omit to expose all.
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

All scaffolded services include `exposure.mcp` by default. Visibility to the orchestrator and `/mcp` endpoint is controlled by the `features.mcpTools` allowlist in `app.config.ts`. If `mcpTools` is omitted, all MCP-capable services are exposed. If it's an array, only the listed tool names are active.

### ServiceContext

Injected into every handler:

```ts
{ db, r2, ai, env, user?, oomol?, waitUntil, enqueue }
```

- `db` — DrizzleClient (PostgresJsDatabase)
- `r2` — R2Bucket
- `ai` — Workers AI binding
- `env` — full CloudflareBindings
- `user` — AuthUser (when authenticated)
- `oomol` — pre-scoped OpenConnector integrations client for the current user (only on authenticated HTTP requests; undefined in cron/queue)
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

### RBAC

Permission checks use a `module:action` format (e.g. `rbac:manage-roles`). The system has three layers:

**Schema** (`src/modules/rbac/schemas/db.ts`):
- `roles` — role definitions (name, description)
- `permissions` — permission definitions (action string)
- `userRoles` — many-to-many user↔role assignment
- `rolePermissions` — many-to-many role↔permission with a `data_scope` column

**Services** (`src/modules/rbac/services/`):
- `create-role`, `list-roles` — role CRUD
- `create-permission`, `list-permissions` — permission CRUD
- `assign-role` — assign a role to a user
- `assign-permission` — assign a permission to a role

**Resolution** (`src/modules/rbac/resolver.ts`):
- `DrizzlePermissionResolver` implements the framework's `PermissionResolver` interface
- `resolvePermissions(userId)` — returns flat action strings
- `resolvePermissionsWithScope(userId)` — returns `{ action, dataScope }[]` with most-permissive-wins deduplication

#### Data Scope (Resource-Level Authorization)

The `role_permissions.data_scope` column controls record-level access:

| Value | Meaning |
|-------|---------|
| `'all'` | User can access all records (default) |
| `'own'` | User can only access records they own |

When a role grants a permission, the scope is stored alongside it. If a user has multiple roles granting the same permission with different scopes, the most permissive scope wins (`'all'` > `'own'`).

The framework middleware resolves the effective scope and injects it into `ServiceContext`:

```ts
handler: async (ctx, input) => {
  const conditions = [];
  if (ctx.dataScope === "own" && ctx.user) {
    conditions.push(eq(records.userId, ctx.user.id));
  }
  // ... build query with conditions
}
```

- `ctx.dataScope` — `'all'` | `'own'` | `undefined` (undefined for non-HTTP contexts like cron/queue)
- JWKS-authenticated requests (from Builduo) default to `dataScope: 'all'`
- If `resolvePermissionsWithScope` is not implemented on the resolver, all permissions default to `'all'`

**Framework exports** for data scope:
- `DataScope` type — `'all' | 'own'`
- `ResolvedPermission` type — `{ action: string; dataScope: DataScope }`
- `resolveDataScope(granted, required)` — pure function to compute effective scope
- `RbacMiddleware.getDataScope(c)` — read scope from Hono context in custom middleware

### Error Handling

- `ValidationError` — structured Zod validation errors (400)
- `ServiceError` — typed errors with code + statusCode (e.g. 409 for conflicts)
- Framework catches and serializes both in API responses

## Commands

```bash
# Development
pnpm dev                          # wrangler dev on port 5173
pnpm run cf-typegen               # regenerate worker-configuration.d.ts from wrangler.jsonc

# Scaffolding
pnpm run scaffold:module <name>   # scaffold a new module (does NOT register schema — see above)
pnpm run scaffold:service <module> <service> [--method GET|POST|...] [--mcp] [--cron "..."] [--queue <name>] [--ws]

# Module Repository
pnpm run repo:list                # list available pre-built modules
pnpm run repo:install <name>      # install from module repo (handles deps, app.config, AND schema barrel)

# Database (Drizzle)
pnpm run db:generate              # generate SQL migration from schema diff
pnpm run db:migrate               # apply pending migrations
pnpm run db:push                  # push schema directly (dev only, no migration file)
pnpm run db:studio                # launch Drizzle Studio GUI
pnpm run db:seed:permissions      # auto-discover permissions from services and seed to DB + create admin role

# Quality
pnpm test                         # vitest --run (single pass, no watch)
pnpm lint                         # eslint (quiet mode)
pnpm lint:fix                     # eslint --fix

# Export
pnpm export                       # export project via scripts/export-project.ts
```

## Conventions

- Use `.js` extensions in all imports (TypeScript with ESM resolution)
- Services are one-per-file in `services/` directories
- DB schemas use Drizzle `pgTable` with UUIDs (v7, time-ordered), timestamps (`created_at`, `updated_at`). 
- Permission strings: `module:action` format, lowercase with hyphens
- Module/service names: lowercase with hyphens (validated by scaffold scripts)
- Auth defaults to `true` on API routes — set `auth: false` to make public
- Tests are colocated (e.g. `create-role.test.ts` next to `create-role.ts`)
- Local secrets go in `.dev.vars` (Cloudflare convention), NOT `.env`
- After adding/changing bindings in `wrangler.jsonc`, run `pnpm run cf-typegen`
- After adding a new Durable Object class, add a migration entry in `wrangler.jsonc` under `"migrations"` with an incremented tag

## Workspace Structure

The `@buildee/framework` package is a local workspace dependency. It is NOT published to npm.

## Utility Libraries (`src/lib/`)

Available helpers — use these before writing your own:

- `auth.ts` — better-auth instance factory (per-request, env-bound)
- `auth-client.ts` — client-side auth helpers
- `crypto.ts` — RSA-OAEP password encryption/decryption
- `mailer.ts` — SMTP email via `worker-mailer`
- `object-manager.ts` — R2 get/upload/delete helpers with MIME detection
- `scraper.ts` — browser automation via Playwright + Stagehand
- `workers-ai-client.ts` — Stagehand `LLMClient` adapter for Workers AI binding
- `ctx.oomol` — pre-scoped OpenConnector integrations client for the current user (Gmail, Notion, Slack, etc.); injected by the framework, only present on authenticated HTTP requests

## Key Implementation Details

- **UUIDs are v7** — time-ordered. Do not use v4. When declared in schema, `defaultRandom()` MUST be used. for example `uuid("id").defaultRandom().primaryKey()`.
- **Zod v4 is primary** — `import { z } from "zod"` gives you Zod 4. A `zod3` alias (`npm:zod@3`) exists for better-auth adapter compatibility only.
- **Social auth is conditional** — providers only activate when `SOCIAL_<PROVIDER>_ENABLED=true` AND credentials are set.
- **SSR pages** — uses `hono/jsx-renderer` + `vite-ssr-components`. Pages live in `src/pages/`, static assets in `public/`.
- **`defineModule()` metadata** — the `env` array declares required env vars (name, type, description, required). The `dependencies` array lists npm packages the module needs. Both are used by `repo:install` for validation and merging.

## MCP Apps (Interactive UI)

Services can return rich interactive UI rendered in both the Builduo dashboard and external MCP hosts (Claude, etc.) via the MCP Apps protocol. Both use the same `/mcp` endpoint and iframe rendering.

### How to Make a Service an MCP App

1. Add `ui: { enabled: true }` to the service's `exposure.mcp`
2. Return a `ui` field (using `UiSchema` type) from the handler alongside your data

```typescript
import { z } from "zod";
import { defineService } from "@buildee/framework";
import type { UiSchema } from "@buildee/framework";

export const listUsers = defineService({
  inputSchema: z.object({}),
  outputSchema: z.object({ users: z.array(z.object({ id: z.string(), name: z.string() })) }),
  exposure: {
    mcp: {
      name: "list_users",
      description: "List all users",
      ui: { enabled: true },
    },
  },
  handler: async (ctx) => {
    const users = await ctx.db.select().from(usersTable);

    const ui: UiSchema = {
      type: "table",
      columns: [
        { key: "name", label: "Name" },
        { key: "email", label: "Email" },
      ],
      rows: users,
      rowActions: [
        {
          type: "button",
          label: "Delete",
          variant: "destructive",
          action: { tool: "delete_user", argsFromRow: ["id"] },
          confirm: "Delete this user?",
        },
      ],
      emptyMessage: "No users yet.",
    };

    return { users, ui };
  },
});
```

### Exposure Configuration

```typescript
exposure: {
  mcp: {
    name: "tool_name",
    description: "What it does",
    ui: { enabled: true },  // Registers ui:// resource + _meta.ui on the MCP server
  },
}
```

Without `ui`, the tool is a normal MCP tool. With it, the framework generates an HTML app and registers it as a `ui://tool_name/app.html` resource served via `resources/read`.

### UiSchema Components

| Type | Key Fields |
|------|------------|
| `text` | `content`, `variant?` (`default`/`muted`/`success`/`warning`/`error`) |
| `button` | `label`, `action: { tool, args?, argsFromRow? }`, `variant?` (`default`/`destructive`/`outline`/`ghost`), `confirm?` |
| `card` | `title?`, `description?`, `children?` |
| `table` | `columns: { key, label, format? }[]`, `rows`, `rowActions?: button[]`, `emptyMessage?` |
| `form` | `fields: { name, label, type, placeholder?, required?, options?, defaultValue? }[]`, `action: { submitTool }`, `submitLabel?` |
| `container` | `direction?` (`row`/`column`), `children` |

Column `format` options: `text`, `date`, `number`, `badge`.
Field `type` options: `text`, `number`, `email`, `select`, `textarea`, `checkbox`.

### Actions

Buttons/row actions call tools via MCP:

```typescript
action: { tool: "delete_user", argsFromRow: ["id"] }
action: { tool: "delete_user", args: { force: true }, argsFromRow: ["id"] }
```

Form submissions pass field values as tool arguments:

```typescript
action: { submitTool: "create_user" }
```

### Composition

Nest components via `children` in `card` or `container`:

```typescript
const ui: UiSchema = {
  type: "container",
  direction: "column",
  children: [
    { type: "text", content: "User Management" },
    { type: "table", columns: [...], rows: [...] },
    { type: "container", direction: "row", children: [
      { type: "button", label: "Add User", action: { tool: "show_create_form" } },
    ]},
  ],
};
```

`UiSchema` accepts a single component or an array.

### Form Mode (`mode: 'form'`)

Shows the UI **before** tool execution so the user fills input via the iframe instead of the orchestrator asking in chat.

```typescript
exposure: {
  mcp: {
    name: "create_todo",
    description: "Create a new todo item. Call immediately — the UI will collect input.",
    ui: { enabled: true, mode: 'form' },
  },
}
```

When `mode: 'form'`:
- The orchestrator does NOT execute the handler. It returns immediately with a signal.
- The iframe renders a form (auto-generated from the tool's `inputSchema`).
- The user fills and submits the form → the iframe calls the tool via MCP → handler executes.
- After execution, the iframe transitions to show the result UI (if handler returns `ui`).

Default mode is `'result'` — UI renders after the handler runs (existing behavior).

### Custom HTML (`customHtml`)

Replace the auto-generated form or UiSchema rendering with arbitrary HTML. Use when predefined components are insufficient.

```typescript
exposure: {
  mcp: {
    name: "create_todo",
    description: "Create a new todo item",
    ui: {
      enabled: true,
      mode: 'form',
      customHtml: `
        <form data-submit-tool="create_todo" class="card container">
          <h3 style="margin-bottom:12px">Create Todo</h3>
          <div class="form-group">
            <label class="form-label">Title <span class="required">*</span></label>
            <input type="text" name="title" placeholder="What needs to be done?" required>
          </div>
          <div class="form-group">
            <label class="form-label">Due Date</label>
            <input type="date" name="dueDate">
          </div>
          <button type="submit" class="btn-default">Create</button>
        </form>
      `,
    },
  },
}
```

Rules for `customHtml`:
- Use `data-submit-tool="<tool_name>"` on `<form>` elements — submission is handled automatically (collects form fields as tool arguments, calls the tool via MCP).
- Use `data-action='{"tool":"<name>","args":{...}}'` on `<button>` elements for non-form tool calls.
- Add `data-confirm="Are you sure?"` on buttons to show a confirmation dialog.
- Empty fields are omitted from the tool call arguments.
- Available CSS classes: `card`, `container`, `form-group`, `form-label`, `required`, `btn-default`, `loading`.
- After successful form submission, the handler's response is rendered (using `ui` schema or `customHtml` from the result).

For result-mode custom HTML, return `customHtml` from the handler instead of `ui`:

```typescript
handler: async (ctx, input) => {
  const todo = await createTodo(ctx, input);
  return {
    todo,
    customHtml: `<div class="card"><h3>Created!</h3><p>${todo.title}</p></div>`,
  };
}
```

Priority: `customHtml` > `ui` schema > auto-generated form / raw JSON fallback.



## Multipart/Form-Data Endpoints

LLM tool-calling interfaces only support JSON inputs — they cannot send binary data or `multipart/form-data` requests directly. When a service accepts file uploads (images, documents, etc.) via `multipart/form-data`, the coder **must** provide an MCP UI (`ui: { enabled: true, mode: 'form' }`) with a `customHtml` form that includes `<input type="file">` fields. This allows the user to upload files through the iframe rather than relying on the orchestrator (which cannot handle binary payloads).

**Rule:** Any endpoint that accepts `multipart/form-data` MUST have an accompanying MCP UI form as its primary interaction method. The orchestrator should call the tool to surface the UI, and the user completes the upload through the rendered form.


## External Integrations (OpenConnector)

Call third-party APIs (Gmail, Notion, Slack, etc.) through OpenConnector using the user's connected accounts. Each user connects their integrations in Builduo — the generated app uses them per-user automatically.

### Setup

No setup needed in the generated app. `OPEN_CONNECTOR_URL` is injected automatically when the project is deployed from Builduo. Each user's runtime token is provisioned per-user by Builduo and injected by the framework as `ctx.oomol` — you never construct a client or pass a user ID. Users connect their accounts via the Integrations tab in the Builduo dashboard.

### Usage

Use the pre-scoped client `ctx.oomol` — it is bound to the current authenticated user's own connections. Do not construct a client and do not pass a user ID; the framework wires it to the session-verified user.

```ts
// In a service handler:
handler: async (ctx, input) => {
  if (!ctx.oomol) {
    // No authenticated user / integrations unavailable (e.g. cron, queue).
    throw new Error("Integrations require an authenticated request");
  }
  const threads = await ctx.oomol.gmail.search_threads({ query: input.query });
  return { threads };
}
```

### API Pattern

`ctx.oomol.{service}.{action}(input)` calls OpenConnector's `POST /v1/actions/{service}.{action}` with the current user's connection.

- `service` — Provider name (e.g. `gmail`, `notion`, `slack`, `github`)
- `action` — Action name (e.g. `search_threads`, `create_page`, `send_message`)
- `input` — Action-specific input object (matches the provider's schema)

### Important Notes

- Integrations are per-user and only available on authenticated HTTP requests (`ctx.user` present). `ctx.oomol` is `undefined` in cron and queue contexts — guard for it before use.
- Never construct an integrations client and never pass a user ID. The framework binds `ctx.oomol` to the session/JWKS-verified user, so a request cannot act on another user's connections.
- The user must connect the integration in Builduo first. If not connected, calls fail (e.g. a 404 error).
- Available actions depend on the provider. Use OpenConnector's action catalog to discover available actions and their input schemas.

### Full Service Example

```ts
import { z } from "zod";
import { defineService } from "@buildee/framework";

export const searchEmails = defineService({
  inputSchema: z.object({ query: z.string() }),
  outputSchema: z.object({ threads: z.array(z.unknown()) }),
  exposure: {
    api: { path: "/emails/search", method: "POST", auth: true },
    mcp: { name: "search_emails", description: "Search Gmail threads" },
  },
  handler: async (ctx, input) => {
    if (!ctx.oomol) throw new Error("Integrations require an authenticated request");
    const threads = await ctx.oomol.gmail.search_threads({ query: input.query });
    return { threads };
  },
});
```
