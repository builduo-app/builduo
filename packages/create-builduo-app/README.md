# create-builduo-app

```bash
npm create builduo-app@latest my-tools
cd my-tools
npx builduo dev
```

Creates a Builduo MCP server from a template (today: `invoice-tracker`), installs its
dependencies and prints the next steps. Options: `--template <name>`, `--no-install`, `--pm <npm|pnpm|yarn|bun>`,
`--database postgres|d1` (default `postgres`; `d1` keeps the data in Cloudflare D1 instead, for apps
you self-host with `builduo self-host`: no `ctx.vectors`, and Builduo doesn't host them).

License: Apache-2.0
