# Invoice tracker

An MCP server built with [Buildee](https://www.npmjs.com/package/@buildee/framework): add invoices,
list them, mark them paid and get reminded about overdue ones, from Claude, ChatGPT or any MCP
client.

```bash
npx buildee dev        # run locally with a test user; prints the MCP URL
npx buildee login      # once
npx buildee deploy     # host it on Builduo; prints the URL and "Add to Claude" details
```

Or host it on your own Cloudflare account, with sign-in by email link and no identity provider:

```bash
npx buildee self-host  # asks a few questions, then sets up the gateway and sign-in and deploys
```

The tools need a Postgres `DATABASE_URL` there too (`npx wrangler secret put DATABASE_URL`).

- Tools: `src/tools.ts`. Tables: `src/db/schema.ts`.
- Local database: put a Postgres `DATABASE_URL` in `.dev.vars` (see `.dev.vars.example`). On
  Builduo the database is created for you.
- Coding agents (Claude Code, Codex, Cursor) read `AGENTS.md`.
