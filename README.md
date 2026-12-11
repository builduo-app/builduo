# Builduo

**Builduo** is an open-source framework for custom MCP servers: write tools as plain
`tool({ name, description, input, handler })` definitions, and people use them from Claude,
ChatGPT or any MCP client. It runs on Cloudflare Workers or Node, behind an OAuth gateway that
signs who is calling, so your tools never handle tokens.

**Builduo** is a hosted product built on Builduo (sign-in, hosting, databases, secrets, logs).
You don't need it: everything in this repository runs on your own accounts. In these docs,
*Builduo* always means the open framework and *Builduo* the hosted product.

License: [Apache-2.0](LICENSE) (with its patent grant), for every package here.

## Start

```bash
npm create builduo-app@latest my-tools
cd my-tools
npx tsc --noEmit
```

```ts
// src/tools.ts
import { z } from "zod";
import { defineTools, tool } from "@builduo/framework";

export default defineTools([
  tool({
    name: "greet",
    description: "Greet the caller by name",
    input: z.object({ greeting: z.string().default("Hello") }),
    handler: async (input, ctx) => ({ message: `${input.greeting}, ${ctx.user!.name}` }),
  }),
]);
```

Each project's `AGENTS.md` is the full guide to `tool()` and `ctx` (database, files, models,
vector search, queues), written for coding agents and people alike.

## Packages

| | |
|---|---|
| [`@builduo/framework`](packages/framework) | `tool()`, `ctx`, the MCP endpoint and the gateway header check |
| [`create-builduo-app`](packages/create-builduo-app) | `npm create builduo-app`: a new project from a template |
| [`@builduo/cli`](packages/cli) | `builduo dev` (local run with a test user and the MCP Inspector) and the Builduo commands |
| [`@builduo/gateway`](packages/gateway) | the OAuth gateway, for any OpenID Connect provider |
| [`@builduo/gateway-auth`](packages/gateway-auth) | verify the gateway's signed headers in any TypeScript MCP server |
| [`@builduo/node`](packages/node) | run a Builduo app on Node: Postgres or PGlite, disk or S3, any model provider |
| [`templates/starter`](templates/starter) | the full starter project, with modules |
| [`modules/`](modules) | optional modules: Telegram, Discord, browser scraping. Their dependencies install only with the module. |

## Run it yourself

See [docs/self-hosting.md](docs/self-hosting.md). In short:

- **Cloudflare:** `wrangler deploy` your app, and deploy `@builduo/gateway` in front of it with
  your OIDC provider (Auth0, Okta, Keycloak, Entra ID, Google, …).
- **Node:** `@builduo/node` serves the same app; put the gateway in front with `UPSTREAM_URL`.

An app on Builduo can leave at any time: [docs/exit-plan.md](docs/exit-plan.md).

## Builduo-only features

A Builduo app talks to Builduo only when it is connected (`BUILDUO_CONNECTED=true`, which
Builduo sets on the apps it hosts). Off, which is the default, the app makes no request to
Builduo or OpenConnector: there is no `/api/external` admin channel, no trust in Builduo-signed
tokens, no `ctx.oomol` and no `ctx.notify` through Builduo.

### OpenConnector and connected accounts

On Builduo, `ctx.oomol` reaches third-party accounts (Gmail, Notion, Slack, …) through
[OpenConnector](https://github.com/oomol-lab/open-connector). Its SDK (`@oomol-lab/connector`) is
MIT. Its server is published as the Docker image `ghcr.io/oomol-lab/open-connector` under the
*OpenConnector License*, a modified Apache-2.0 (releases up to v1.9.4 are plain Apache-2.0).
That license lets you self-host it for your own organization and products; offering
OpenConnector itself to others as a hosted service needs a commercial license from its authors.
Read its LICENSE before relying on this summary.

Tools should call connected services through `ctx.connections`
(`ctx.connections.service("github").get("/user/repos")`): the provider's own API paths behind a
broker-neutral interface. On Builduo the broker is OpenConnector; off Builduo you plug in your own
with the platform hook's `connections` backend, for example your own OpenConnector through
`openConnectorBackend(client)`, or code that calls the provider with credentials you hold. Tool
code doesn't change. `ctx.oomol` (OpenConnector's action catalog) is a Builduo-connected feature
and undefined off Builduo. Either way you register your own OAuth apps with each provider. Builduo
doesn't run a broker for you.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md). Pull requests run typecheck and tests for every package,
the invoice template on `@builduo/node` behind the gateway, a clean install of the packed
packages, and license and secret checks.
