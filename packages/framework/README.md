# @builduo/framework

Write MCP tools as plain `tool()` definitions and run them on Cloudflare Workers behind the
Builduo gateway, which handles OAuth with Claude/ChatGPT and tells your tools who is calling.

```ts
import { z } from "zod";
import { defineTools, tool } from "@builduo/framework";

export default defineTools([
  tool({
    name: "greet",
    description: "Say hello to the caller",
    input: z.object({ name: z.string().optional() }),
    handler: async (input, ctx) => ({ message: `Hello ${input.name ?? ctx.user?.name ?? "there"}` }),
  }),
]);
```

Add `route: { method: "GET", path: "/items" }` to a tool to also serve it at `/api/items` for your own
frontend (same handler, schemas, scopes and `ctx.user`). `route({ name, method, path, input, handler })`
makes HTTP-only endpoints such as webhooks; only `route()` can be `public: true`. The app serves an
OpenAPI 3.1 document at `/openapi.json` (alias `/doc`), and errors use one envelope,
`{ error, message, details? }`.
Pages: `page({ path, handler: (c, ctx) => c.html(<Home />) })`, passed as `pages` to `AppBuilder.build`,
serves public HTML at the app's URL with Hono (JSX or `html`), with `ctx` and no caller.
The framework trusts only the signed `X-Builduo-*` headers the gateway adds. It does no token
checking of its own: run it behind the gateway.
Start a project with `npm create builduo-app@latest`; the project's `AGENTS.md` is the full guide
(`ctx.user`, `ctx.db`, `ctx.secrets`, `ctx.notify`, `ctx.storage`, `ctx.ai`, `ctx.connections`, UI,
modules).

Status: 0.x. The API may change between minor versions.

License: Apache-2.0
