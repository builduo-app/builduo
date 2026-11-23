# Invoice tracker

An MCP server built with [Buildee](https://www.npmjs.com/package/@buildee/framework): add invoices,
list them, mark them paid and get reminded about overdue ones, from Claude, ChatGPT or any MCP
client.

```bash
npx buildee dev        # run locally with a test user; prints the MCP URL
npx buildee login      # once
npx buildee deploy     # host it on Builduo; prints the URL and "Add to Claude" details
```

- Tools: `src/tools.ts`. Tables: `src/db/schema.ts`.
- Local database: put a Postgres `DATABASE_URL` in `.dev.vars` (see `.dev.vars.example`). On
  Builduo the database is created for you.
- Coding agents (Claude Code, Codex, Cursor) read `AGENTS.md`.
