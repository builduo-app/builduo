# Builduo app guide

This project is a **Builduo app**: a custom MCP server ("tools") that runs on Cloudflare Workers and
is hosted by Builduo. People use its tools from Claude, ChatGPT or any MCP client. Builduo's
gateway signs them in, checks they may use the app and tells the app who they are.

You write tools. Builduo handles sign-in, hosting, the database, secrets, email and logs.

## The short version

- Tools live in **`src/tools.ts`**, one `tool({...})` each, registered with `defineTools([...])`.
- A tool has a `name` (snake_case verb: `add_invoice`), a `description` the model reads, a Zod
  `input` object and an async `handler(input, ctx)`.
- Everything a handler needs is on `ctx`: who is calling (`ctx.user`), the data scope
  (`ctx.tenant`), the database (`ctx.db`), secrets, email, files, models, vector search and
  connected accounts.
- Never use `process.env`, raw Cloudflare bindings (`env.*`) or your own auth. Use `ctx`.
- Check your work with `npx tsc --noEmit`; run it locally with `builduo dev`.

## A complete tool

```ts
// src/tools.ts
import { z } from "zod";
import { and, eq } from "drizzle-orm";
import { defineTools, tool } from "@builduo/framework";
import { invoices } from "./db/schema.js";

export default defineTools([
  tool({
    name: "add_invoice",
    description: "Record an invoice sent to a client. Amount is in the invoice currency.",
    input: z.object({
      client: z.string().min(1).describe("Client name"),
      amount: z.number().positive().describe("Amount due"),
      dueDate: z.iso.date().describe("Due date, YYYY-MM-DD"),
    }),
    handler: async (input, ctx) => {
      const [row] = await ctx.db
        .insert(invoices)
        .values({ ...input, tenantId: ctx.tenant!.id, userId: ctx.user!.id })
        .returning();
      return { invoice: row };
    },
  }),

  tool({
    name: "list_invoices",
    description: "List the caller's invoices, newest first.",
    input: z.object({ unpaidOnly: z.boolean().optional() }),
    handler: async (input, ctx) => {
      const mine = and(eq(invoices.tenantId, ctx.tenant!.id), eq(invoices.userId, ctx.user!.id));
      const rows = await ctx.db
        .select()
        .from(invoices)
        .where(input.unpaidOnly ? and(mine, eq(invoices.paid, false)) : mine);
      return { invoices: rows };
    },
  }),
]);
```

`src/app.config.ts` imports this file and lists it in `modules` (and the pages in
`src/pages.tsx`, see "Pages", in `pages`); you don't need to touch `src/index.ts`.

## `tool({...})` options

| Option | Required | What it does |
|---|---|---|
| `name` | yes | What the model calls. Letters, digits, `_`, `-`; use snake_case verbs. Unique per app. |
| `description` | yes | When and why to use the tool. The model decides from this alone: say what it returns and any limits. |
| `input` | yes | `z.object({...})`. Use `.describe()` on fields; the model sees it. Input is validated before your handler runs. |
| `output` | no | `z.object({...})`. When set, clients get the result as structured content, validated against it. |
| `ui` | no | `true` or `{ mode: "form" \| "result", customHtml? }`: an interactive MCP Apps view (see below). |
| `scopes` | no | Scopes a caller needs, all of them, e.g. `["invoices:write"]` (letters, digits, `.:_-`). People without them don't see the tool and can't call it; the app's owner grants scopes to roles and people in Builduo. Leave out for a tool everyone with access may use. |
| `handler` | yes | `async (input, ctx) => result`. Return plain JSON-serializable data. Throw an `Error` to fail the call; its message goes back to the client. |

`defineTools(tools, { secrets })` registers the list as the app's `tools` module. Declare every
secret the tools read in `secrets` (see Secrets).

## `ctx`: what a handler gets

| Property | What it is |
|---|---|
| `ctx.user` | The person calling: `{ id, email, name }`. `id` is their id **in this app**: stable, opaque, different in every other app. Set on every MCP call; in a scheduled run it is the person who scheduled it. |
| `ctx.tenant` | `{ id }`: the data scope (for now, the app itself). |
| `ctx.db` | Drizzle client for the app's Postgres database. If the app has none, reading it throws an error that says how to get one. |
| `ctx.secrets` | `get(name)` → value or `undefined`; `require(name)` → value, or throws saying where to set it. |
| `ctx.notify(user, message)` | Notifies a person who uses this app through Builduo: by email, or on Slack if they chose it. `ctx.notify({ channel: "ops" }, message)` posts to a team channel (Slack or webhook) set up in Builduo. No mail or Slack setup in code. |
| `ctx.storage` | Files: `put(key, body, { contentType })`, `get(key)` → `{ text(), arrayBuffer(), body, size } \| null`, `list({ prefix })`, `delete(key)`. |
| `ctx.ai` | Models: `generate({ prompt, system?, messages?, model? })` → `{ text }`; `embed(texts)` → `number[][]`. |
| `ctx.vectors` | Vector search in the app's database: `upsert([{ id, vector, metadata }])`, `query(vector, { topK, filter })` → `[{ id, score, metadata }]`, `delete(ids)`. Scoped to the tenant by default. |
| `ctx.connections` | Calls a connected service's own API (GitHub, Notion, Slack…) through an account connected in Builduo: the project's, or the caller's own for services set to "each user's own account". `undefined` until one is connected. (`ctx.oomol`, the older action-catalog client, still works; don't use it in new code.) |
| `ctx.enqueue(queue, payload)` | Hand work to a queue-exposed service (for long jobs; see Modules). |
| `ctx.waitUntil(promise)` | Keep work running after the response is sent. |

### Keying data by person

Store `tenantId` and, when a row belongs to one person, `userId` on every row, and filter by
both on every read and write. One app serves many people; never return another person's rows.

```ts
const mine = and(eq(invoices.tenantId, ctx.tenant!.id), eq(invoices.userId, ctx.user!.id));
await ctx.db.update(invoices).set({ paid: true }).where(and(mine, eq(invoices.id, input.id)));
```

## Database

Tables are Drizzle `pgTable` definitions in **`src/db/schema.ts`** (the file `drizzle.config.ts`
points to). Builduo creates a Postgres database the first time the app's tools use `ctx.db` and
applies the schema on every deploy. Apps that store nothing never get one.

```ts
// src/db/schema.ts
import { boolean, date, numeric, pgTable, text, timestamp, uuid } from "drizzle-orm/pg-core";

export const invoices = pgTable("invoices", {
  id: uuid("id").defaultRandom().primaryKey(),
  tenantId: text("tenant_id").notNull(),
  userId: text("user_id").notNull(),
  client: text("client").notNull(),
  amount: numeric("amount", { mode: "number" }).notNull(),
  dueDate: date("due_date").notNull(),
  paid: boolean("paid").notNull().default(false),
  createdAt: timestamp("created_at").notNull().defaultNow(),
});
```

- Primary keys: `uuid("id").defaultRandom().primaryKey()`.
- Add `created_at`; add `updated_at` when rows change.
- Schema changes become migrations in `drizzle/` (`drizzle-kit generate`), which the deploy
  applies in journal order. Never edit or remove a migration that has been deployed: the deploy
  refuses a `drizzle/` that doesn't start with the migrations the database already has.
- A project connected to a GitHub repo commits its own `drizzle/`: run `npx drizzle-kit generate`
  and commit the files with the schema change. A push whose schema changed without its migration
  is refused, and Builduo never writes migration files into the repo.
- Prefer adding columns (nullable or with a default) over renaming or dropping them: existing rows
  must survive. A migration with `DROP TABLE`, `DROP COLUMN`, `DROP SCHEMA`, `TRUNCATE` or a
  column type change is refused unless the file has the line `-- builduo:allow-destructive`.
  Add it only when the person asked for that data to be deleted: run `npx drizzle-kit generate`
  (or the `generate_migration` tool), put the line at the top of the new file, then deploy. Otherwise keep the column (make it
  nullable, stop using it) and say so.
- Never rename a table or column in one edit of the schema: `drizzle-kit generate` then asks
  "created or renamed?", which nobody can answer on deploy, and the check fails. Rename in three
  migrations, so generate never has to ask (example: `invoices.notes` becomes `memo`):

  1. Add `memo` (nullable) next to `notes` in the schema, then `npx drizzle-kit generate`.
  2. `npx drizzle-kit generate --custom --name copy_notes_to_memo`, and put the copy in the new file:

     ```sql
     UPDATE "invoices" SET "memo" = "notes";
     ```

  3. Switch the code to `memo`, remove `notes` from the schema, `npx drizzle-kit generate`, and add
     `-- builduo:allow-destructive` at the top of that migration (the rename is why `notes` goes).

  A table is renamed the same way: create the new table, copy with `INSERT INTO … SELECT …`, then
  drop the old one. Don't write `ALTER TABLE … RENAME` by hand: drizzle's snapshot wouldn't know,
  and the next generate would ask again.
- Locally, put a `DATABASE_URL` in `.dev.vars` to use a database with `builduo dev`.

## Secrets

API keys and passwords are never written in code, chat or the repo. Declare them by name:

```ts
export default defineTools([...], {
  secrets: { STRIPE_KEY: "Stripe secret key, used by charge_invoice" },
});

// in a handler
const key = ctx.secrets.require("STRIPE_KEY");
```

The owner sets values in the Builduo dashboard (project → Settings → Secrets) or with
`builduo secrets set STRIPE_KEY`. Builduo refuses to deploy while a declared secret is missing and
says which. Locally, put values in `.dev.vars` (never committed).

## Notifications: `ctx.notify`

```ts
await ctx.notify(ctx.user!, "2 invoices are overdue");
await ctx.notify(ctx.user!, { subject: "Overdue invoices", text: lines.join("\n") });
await ctx.notify({ channel: "ops" }, "Nightly import finished: 42 rows");
```

- A person gets it by email, or on Slack if they chose Slack on their page for the app (email is
  the default and the fallback). The result's `via` says which.
- `{ channel: "name" }` posts to a team channel the project's editors added in Builduo (Settings →
  Notifications): a Slack channel or a webhook. Use the names the owner gives you; an unknown
  name throws `NotifyError` with code `UNKNOWN_CHANNEL`.
- Rate-limited per app, person and channel. Throws `NotifyError` (with `status` and `code`) when
  Builduo refuses: unknown person or channel, no longer allowed to use the app, or limit reached.
- **Never swallow a failure silently.** If the email is a side effect the tool can live without,
  catch the error, log it with `console.error` (it shows in the app's logs) and say in the
  result that the email wasn't sent and why:

```ts
let emailed = false;
let emailError: string | undefined;
try {
  await ctx.notify(ctx.user!, { subject: "Overdue invoices", text });
  emailed = true;
} catch (err) {
  emailError = err instanceof Error ? err.message : String(err);
  console.error("[list_overdue] email not sent:", err);
}
return { overdue, emailed, ...(emailError ? { emailError } : {}) };
```

Scheduled runs (people schedule a tool from Claude with Builduo's `schedule_tool`) call the tool
as the person who scheduled it, so `ctx.user` is who to email.

## Connected accounts: `ctx.connections`

Third-party APIs go through the accounts connected in Builduo (Settings → Connected accounts).
By default every caller acts through the project's accounts. For a service the editors set to
"each user's own account", the same call acts as the **caller's** linked account instead (in a
scheduled run, the person who scheduled it). Your code doesn't change.

Call the service's **own HTTP API**, with the paths from its API documentation:

```ts
if (!ctx.connections) throw new Error("Connect a GitHub account to this app in Builduo first");
const github = ctx.connections.service("github");
const res = await github.get<{ name: string }[]>("/user/repos", { per_page: 50 });
if (!res.ok) throw new Error(`GitHub answered ${res.status}`);
await ctx.connections.service("slack").post("/chat.postMessage", { channel: "C123", text: "Done" });
```

- Paths start with `/` and are relative to the service's API (never a full URL); `get`, `post`,
  `put`, `patch`, `delete`, or `request(service, { method, path, query, headers, body })`.
- A provider error comes back as `res.status` / `res.ok` / `res.data`; it isn't thrown.
- Never construct a client, read a credential or pass an account id.
- When the connection itself fails, the call throws `ConnectionError` with a `code`:
  `account_not_linked` (the caller must link their own account: the message and `linkUrl` say
  where; let it reach the caller, the tool result then says `ACCOUNT_NOT_LINKED`),
  `not_connected`, `reconnect_needed`, `rate_limited`, `invalid_request` or `unavailable`.

`ctx.oomol` (`ctx.oomol.<service>.<action>(input)`) is the older client tied to one connector's
action catalog. Existing code keeps working; write new code with `ctx.connections`.

## Files, models and vector search

```ts
await ctx.storage.put(`receipts/${id}.pdf`, bytes, { contentType: "application/pdf" });
const file = await ctx.storage.get(`receipts/${id}.pdf`); // null when missing

const { text } = await ctx.ai.generate({ system: "Answer in one sentence.", prompt: input.question });

// Semantic search: embed, store, then find the nearest notes
const [vector] = await ctx.ai.embed([input.text]);
await ctx.vectors.upsert([{ id: note.id, vector, metadata: { userId: ctx.user!.id, title: note.title } }]);
const [queryVector] = await ctx.ai.embed([input.question]);
const matches = await ctx.vectors.query(queryVector, { topK: 5, filter: { userId: ctx.user!.id } });
```

`ctx.vectors` lives in the app's Postgres (pgvector), so using it gets the app a database like
`ctx.db` does. Items are kept per tenant; put `userId` in the metadata and filter on it for
personal data.

Key stored files by tenant (and user) the same way as rows: `${ctx.tenant!.id}/${ctx.user!.id}/…`.

## Interactive UI (MCP Apps)

Set `ui: true` and return a `ui` field (type `UiSchema` from `@builduo/framework`) next to the
data. Clients that support MCP Apps render it; others show the data.

```ts
tool({
  name: "show_invoices",
  description: "Show the caller's invoices as a table",
  input: z.object({}),
  ui: true,
  handler: async (_input, ctx) => {
    const rows = await listMine(ctx);
    const ui: UiSchema = {
      type: "table",
      columns: [
        { key: "client", label: "Client" },
        { key: "amount", label: "Amount", format: "number" },
        { key: "dueDate", label: "Due", format: "date" },
      ],
      rows,
      rowActions: [{ type: "button", label: "Mark paid", action: { tool: "mark_paid", argsFromRow: ["id"] } }],
      emptyMessage: "No invoices yet.",
    };
    return { invoices: rows, ui };
  },
});
```

Components: `text` (`content`, `variant`), `button` (`label`, `action: { tool, args?, argsFromRow? }`,
`variant`, `confirm`), `card` (`title`, `description`, `children`), `table` (`columns`, `rows`,
`rowActions`, `emptyMessage`; column `format`: `text`, `date`, `number`, `badge`), `form`
(`fields`, `action: { submitTool }`, `submitLabel`; field `type`: `text`, `number`, `email`,
`select`, `textarea`, `checkbox`), `container` (`direction`, `children`). `UiSchema` is one
component or an array.

`ui: { mode: "form" }` shows a form generated from `input` **before** the handler runs (the user
fills it in instead of the model asking). `customHtml` replaces the generated view; in it, use
`<form data-submit-tool="tool_name">` and `<button data-action='{"tool":"x","args":{}}'>`.
File uploads need a form-mode UI with `<input type="file">`: models can't send binary input.

## HTTP routes for your own frontend
Apps can be the backend of the developer's own frontend (a website or mobile app). Add `route` to
a tool and it is also served at `/api<path>`: same handler, input and output schemas, scopes and
`ctx.user` as the tool.
```ts
tool({
  name: "list_invoices",
  description: "List the caller's invoices",
  input: z.object({ status: z.enum(["open", "paid"]).optional() }),
  route: { method: "GET", path: "/invoices" }, // served at /api/invoices
  handler: async (input, ctx) => listMine(ctx, input.status),
});
```
- Write paths WITHOUT `/api`. Every `{param}` segment (`/invoices/{id}/paid`) must be a field of `input`.
- GET inputs come from the query string (numbers and booleans are parsed). POST, PUT and PATCH
  inputs come from a JSON body, or multipart with `contentType: "multipart"`.
- HTTP-only endpoints, such as webhooks, use `route({ name, description, method, path, public?,
  scopes?, input, output?, handler })`. `public: true` needs no sign-in: check the caller yourself
  (for example a webhook secret header). `ctx.user` is undefined there, and public calls are still
  rate-limited and billed. Only `route()` can be public; tools can't.
- `/api/external` is reserved for Builduo. Two routes can't share a method and path, and names
  (tools and routes together) must be unique. A bad route stops the app from starting, with a message naming it (run_check catches it).
- Every app serves a public OpenAPI 3.1 document at `/openapi.json` (alias `/doc`): servers, the
  OAuth scheme, a stable `operationId` per route (the tool or route name in camelCase, such as
  `listInvoices`) and one error envelope `{ error, message, details? }` with these codes:
  VALIDATION_ERROR 400, UNAUTHORIZED 401, USAGE_LIMIT_REACHED and PROJECT_PAUSED 402, FORBIDDEN and
  INSUFFICIENT_SCOPE 403, NOT_FOUND 404, RATE_LIMITED 429, INTERNAL_ERROR 500. Give that URL to a
  frontend agent or code generator. It is `openapiUrl` in `get_project` and `get_project_context`,
  and in the dashboard's Connect tab.
- Sign-in for a frontend: the developer registers it (name, redirect URLs, allowed origins) in the
  Connect tab, "Frontends" section, or with the MCP tools `add_frontend`, `update_frontend` and
  `remove_frontend`. The frontend uses Builduo-hosted OAuth: authorization code with PKCE (S256),
  the frontend's client id, and `resource` set to the app URL on both the authorize and the token
  request. It calls `/api/*` with `Authorization: Bearer <access token>`. Refresh tokens rotate.
  Sign out with `POST <builduo>/oauth/revoke`. CORS allows exact registered origins (plus
  `http://localhost:*` for development), never `*`, and uses no cookies.
- Calls from the developer's own server use a Builduo API token (created in the dashboard). The
  gateway checks it and the call acts as the token's creator.
- The gateway applies access mode, scopes, rate limits and usage limits to `/api` like it does to
  `/mcp`. Every API call that reaches the app is billed as a call.
- `builduo dev` signs the test user on `/api` too and allows any localhost origin.
### Keep the API compatible
Services with a route back a frontend that is already deployed. Compatible changes: add routes,
add optional input fields, add response fields. Breaking changes: removing or renaming a route or
a response field, changing a field's type, making an input required, removing an enum value, or
renaming a tool or route (that changes its `operationId`). Don't make a breaking change unless the
person asked for one; if they did, say so and explain what will stop working. Builduo checks it:
`run_check` warns about each break (its `api` step) and `deploy` refuses it. To break the API on
purpose, only when the person asked: `deploy` or `redeploy` with `allowBreakingApi: true`, or
`request_change` with `allowBreakingApi: true`; `builduo deploy --allow-breaking-api`; or, for a
connected repo, a line `builduo: allow-breaking-api` in the commit message.
## Pages

An app can serve its own web pages: public HTML at the app's URL, rendered by routes in
`src/pages.tsx` with Hono's JSX. Use them for a landing page, a small game or a public form.
Anyone can open them (no sign-in), so a page has no `ctx.user` or `ctx.tenant`; pages for
signed-in people are not supported yet.

```tsx
import { page } from "@builduo/framework";
import { desc } from "drizzle-orm";
import { dishes } from "./db/schema.js";

export default [
  page({
    path: "/",
    handler: async (c, ctx) => {
      const top = await ctx.db.select().from(dishes).orderBy(desc(dishes.plays)).limit(5);
      return c.html(
        <Layout title="Guess the dish">
          <h1>Guess the dish</h1>
          <ul>{top.map((d) => <li>{d.name}</li>)}</ul>
        </Layout>,
      );
    },
  }),
  page({ path: "/dishes/:slug", handler: (c, ctx) => /* c.req.param("slug") */ c.html(<Layout title="…">…</Layout>) }),
  page({ path: "/feedback", method: "POST", handler: async (c, ctx) => { const form = await c.req.parseBody(); /* … */ return c.redirect("/thanks"); } }),
];
```

- `page({ path, method?, handler(c, ctx) })`: `c` is Hono's context (`c.html`, `c.req.param`,
  `c.req.query`, `c.req.parseBody`, `c.redirect`); `ctx` has the building blocks (`ctx.db`,
  `ctx.storage`, `ctx.ai`, `ctx.secrets`…). Read data straight from `ctx`: a page doesn't call
  the app's own `/api`. `method` is GET (default) or POST, for plain HTML forms.
- Pages are listed in `pages` in `src/app.config.ts` (the default export of `src/pages.tsx`).
- A page is public: show only what anyone may see, validate what a form sends, and never treat
  an id from the page as proof of who someone is.
- For interactivity, add small client scripts as files in `public/` (`<script type="module"
  src="/play.js">`); a script that saves something posts to a page or a public `route()`. There is no
  build step for client code (no bundler, React or Tailwind compile).
- `public/` holds the pages' static files (`style.css`, images, fonts, scripts), served as they
  are. Everything there is public: never put secrets or private data in it.
- The app's own paths can't be pages or static files: `/mcp`, `/api`, `/openapi.json`, `/doc`,
  `/.well-known`, `/oauth`, `/sign-in`, `/sign-out` and `/__…` (`page()` throws; deploys refuse files).
- Design: follow `DESIGN.md` at the project root when it exists (the person's design direction:
  audience, feel, colours, type, references, voice). Keep its colours and fonts as CSS variables in
  `public/style.css`, which every page's layout links. Without it, ask for the direction before
  building a page, or use a calm default (system fonts, one accent colour, generous spacing) and
  write it down in `DESIGN.md`.
- Build pages mobile-first, with real text contrast, labels on form fields, `alt` on images, and
  no external scripts or trackers unless the person asked for them.
- `builduo dev` serves the pages at the local URL it prints, next to `/mcp` and `/api`.

## Growing beyond one file

`src/tools.ts` can import helpers from other files, and tools can be split into `src/tools/*.ts`
files whose arrays you spread into one `defineTools([...])`. For an HTTP API, use `route` on a tool
(above). For cron jobs and queue workers, use modules:

```
src/modules/<name>/
├── module.config.ts    # defineModule({ name, env, dependencies, services: [...] })
├── schemas/db.ts       # pgTable definitions (re-export them from src/db/schema.ts)
└── services/<service>.ts
```

```ts
import { defineService } from "@builduo/framework";

export const nightlyReport = defineService({
  inputSchema: z.object({}),
  outputSchema: z.object({ sent: z.number() }),
  exposure: {
    // any of: mcp: { name, description }, schedule: { cron }, queue: { name }
    schedule: { cron: "0 7 * * *" },
  },
  handler: async (ctx, input) => ({ sent: 0 }), // note: (ctx, input) for services
});
```

List modules in `modules` in `src/app.config.ts`. A module's tables live in its `schemas/db.ts` and
must be re-exported from `src/db/schema.ts` (`export * from "../modules/<name>/schemas/db.js";`).
Projects that already use modules keep that structure; new tools may go in `src/tools.ts`.
Cron and queue runs have no `ctx.user`.

`features.mcpTools` in `src/app.config.ts` (optional) is an allowlist of tool names served on
`/mcp`; omit it to serve every tool.

## How people reach the app

- `/mcp` and `/api` are only reachable through the Builduo gateway, which runs OAuth with the
  client, checks the app's access settings (owner only by default) and adds signed identity headers. The
  framework verifies them and fills `ctx.user` and `ctx.tenant`. Never read identity from request
  headers, input or anything else.
- The app has no accounts, login pages, roles or permissions. Don't add any.
- Each app gets a permanent URL `https://<slug>.<apps domain>`; people add `<url>/mcp` to their
  client ("Add to Claude" links and `claude mcp add` lines are in the dashboard and CLI output).

## Self-hosted apps

The project is self-hosted when it has a `builduo.self-host.json` file: it runs on the owner's own
Cloudflare account, with no Builduo behind it. The app code is the same; what's around it changes.

- `npx builduo self-host` set it up and deploys it: the gateway and sign-in (`@builduo/gateway`,
  and `@builduo/issuer` with email-link sign-in or the owner's own OpenID provider) in front of the
  app. Re-run it to deploy again; it reuses the recorded answers and sets only missing secrets.
  `npx builduo self-host --check` verifies the deployment. Never edit `builduo.self-host.json` or
  the generated `src/worker.ts` by hand; `src/index.ts` stays the app's entry.
- The gateway still signs people in and fills `ctx.user`, so the rules above hold: no accounts,
  login pages, roles or permissions in the app. Who may sign in is set by `builduo self-host`
  (`--allowed-emails`, `--allowed-domains`); `npx builduo issuer users` lists people and
  `npx builduo issuer revoke <email>` blocks one.
- Not available: `builduo deploy`, `pull` and `logs`; `ctx.notify` (it throws); `ctx.connections`
  and integrations; the dashboard, including its Connect tab for frontends.
- Secrets: `npx wrangler secret put NAME`, not `builduo secrets set`. Logs: `npx wrangler tail`.
- Database: any Postgres the owner chose in `builduo self-host`, reached through Cloudflare
  Hyperdrive (a `HYPERDRIVE` binding in `wrangler.jsonc`) or a `DATABASE_URL` secret; `ctx.db`
  works the same either way. Generate migrations as above (`npx drizzle-kit generate`); re-running
  `npx builduo self-host` with the connection string applies them before it deploys. Never put the
  connection string in a file of the project other than `.dev.vars`.
- Full guide: https://github.com/builduo-app/builduo/blob/main/docs/self-hosting.md

### Apps on Cloudflare D1

The app's database is Cloudflare D1 (SQLite) when `src/db/schema.ts` uses `sqliteTable` and
declares `interface Register { database: "d1" }` (projects made with
`npm create builduo-app -- --database d1`). Such an app is self-hosted only. What changes from the
Postgres guidance above:

- Tables: `sqliteTable` from `drizzle-orm/sqlite-core`. Ids:
  `text("id").primaryKey().$defaultFn(() => crypto.randomUUID())`; dates: `text` (YYYY-MM-DD);
  timestamps: `integer("…", { mode: "timestamp" })`; booleans: `integer("…", { mode: "boolean" })`;
  amounts: `real`.
- No `ctx.vectors`: it needs Postgres (a type error, and it throws). No interactive transactions:
  `ctx.db.batch([...])` instead of `ctx.db.transaction(...)`.
- Migrations: `npx drizzle-kit generate` writes them to `drizzle/`; commit them. `builduo dev`
  applies them to the local database, and re-running `npx builduo self-host` to the deployed one.
  The rules above about destructive changes and renames still hold.
- `builduo deploy` refuses the app. Never move the schema to `pgTable` unless the person asks to
  move the app to Postgres.

## Working on the project

```bash
npx tsc --noEmit         # type-check: run after every change
builduo dev              # run locally with a test user; prints the MCP URL and an Inspector link
builduo deploy           # ship it (refused if the project changed since your last pull)
builduo pull             # fetch the latest code from Builduo (e.g. after a change made from Claude)
builduo secrets set NAME # set a secret (prompted, never echoed)
builduo logs             # recent tool calls and errors
npm test                 # the project's tests (test/*.test.ts)
```

`deploy`, `pull`, `secrets` and `logs` talk to Builduo: a self-hosted project uses the commands in
"Self-hosted apps" instead.

## Tests

Put tests in `test/*.test.ts`, written with Node's built-in runner (`node:test` and
`node:assert/strict`); `npm test` runs them with `tsx --test`. Builduo runs them on every check and
deploy, in the project's sandbox, which has no network: test plain logic (input handling,
calculations, formatting) or pass fakes in, and never call a real service or database from a test.
A failing test blocks the deploy, with the test's file, name and message.

## Rules

- TypeScript, ESM, Zod v4 (`import { z } from "zod"`). Relative imports end in `.js`.
- Import the framework as `@builduo/framework`, never by relative path.
- Tools return data, not prose for the user; keep results small (page long lists).
- Validate with Zod, not by hand. Describe fields so the model fills them correctly.
- Every query is scoped by `tenantId` (and `userId` for personal data).
- Throw `Error`s with messages a person can act on; log unexpected failures with `console.error`.
- No `process.env`, no `env.*` bindings, no raw `fetch` to Builduo: use `ctx`.
- No secrets in code, comments, tests or `wrangler.jsonc`.
- Don't edit `AGENTS.md`, `CLAUDE.md`, `.env*`, `.dev.vars`, key files or the bindings in
  `wrangler.jsonc`: Builduo refuses those changes from every writer.
- Every deploy runs the same check: typecheck, lint errors, a stub scan and loading the app's
  tools. A handler that only returns a constant, is empty, or only throws "not implemented" is a
  stub and blocks the deploy. If a constant result is really intended (a version or ping tool),
  put the comment `builduo-allow-constant` inside the handler.
- Only Workers-compatible packages (no native modules, no filesystem, no child processes).
