# Invoice tracker

An MCP server built with [Builduo](https://www.npmjs.com/package/@builduo/framework): add invoices,
list them, mark them paid and get reminded about overdue ones, from Claude, ChatGPT or any MCP
client.

```bash
npx builduo dev        # run locally with a test user; prints the MCP URL
npx builduo login      # once
npx builduo deploy     # host it on Builduo; prints the URL and "Add to Claude" details
```

Or host it on your own Cloudflare account, with sign-in by email link and no identity provider:

```bash
npx builduo self-host  # asks a few questions, then sets up the gateway and sign-in and deploys
```

It also asks for the app's Postgres database (Neon's free tier works), puts Cloudflare Hyperdrive
in front of it and applies the migrations. (A project made with `--database d1` keeps its data in
Cloudflare D1 instead: no question, and `builduo deploy` doesn't apply to it.) Re-run `npx builduo self-host` to deploy
again; `builduo deploy`, `pull`, `secrets` and `logs` are for apps hosted on Builduo. Coding agents
find the details in `AGENTS.md` ("Self-hosted apps").

- Tools: `src/tools.ts`. Tables: `src/db/schema.ts`.
- Local database: put a Postgres `DATABASE_URL` in `.dev.vars` (see `.dev.vars.example`). On
  Builduo the database is created for you.
- Coding agents (Claude Code, Codex, Cursor) read `AGENTS.md`.
