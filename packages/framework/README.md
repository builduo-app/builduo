# @buildee/framework

Write MCP tools as plain `tool()` definitions and run them on Cloudflare Workers behind the
Builduo gateway, which handles OAuth with Claude/ChatGPT and tells your tools who is calling.

```ts
import { z } from "zod";
import { defineTools, tool } from "@buildee/framework";

export default defineTools([
  tool({
    name: "greet",
    description: "Say hello to the caller",
    input: z.object({ name: z.string().optional() }),
    handler: async (input, ctx) => ({ message: `Hello ${input.name ?? ctx.user?.name ?? "there"}` }),
  }),
]);
```

Start a project with `npm create buildee-app@latest`; the project's `AGENTS.md` is the full guide
(`ctx.user`, `ctx.db`, `ctx.secrets`, `ctx.notify`, `ctx.storage`, `ctx.ai`, `ctx.connections`, UI,
modules).

Status: 0.x. The API may change between minor versions.

License: Apache-2.0
