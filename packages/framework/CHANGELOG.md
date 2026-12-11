# @builduo/framework

## 0.2.0

### Minor Changes

- a9746d7: `ctx.connections`: call a connected service's own API through a broker-neutral interface.

  - `ctx.connections.service("github").get("/user/repos")` (and `post`, `put`, `patch`, `delete`,
    `request`). Paths are the provider's API paths; provider errors come back as `status`/`ok`;
    broker failures throw `ConnectionError` with a neutral `code` (`account_not_linked` with
    `linkUrl`, `not_connected`, `reconnect_needed`, `rate_limited`, `invalid_request`,
    `unavailable`). Account routing (the project's or the caller's own) is the same as `ctx.oomol`.
  - On Builduo it goes through OpenConnector's passthrough proxy (`openConnectorBackend`).
    Self-hosted, pass any backend as `connections` in the `BuilduoPlatform` hook.
  - New exports: `createConnections`, `ConnectionError`, `openConnectorBackend`,
    `createConnectionsFromEnv` and the `Connections*` types. `ctx.oomol` is unchanged.
  - `@builduo/node`: `createNodeApp({ connections })` sets that backend.

- a9746d7: `ctx.notify` and `ctx.oomol` for teams (Builduo 6.4 and 6.5).

  - `ctx.notify({ channel: "ops" }, message)` posts to a team channel set up in Builduo (a Slack
    channel or a webhook). Notifications to a person go by email or Slack, as they chose; the result
    has `via`.
  - `ctx.oomol` acts as the caller's own linked account for services the project sets to "each
    user's own account" (`OPEN_CONNECTOR_ACCOUNTS`). A caller without one gets a `ConnectorError`
    with code `account_not_linked` and a link; MCP tools report it as `ACCOUNT_NOT_LINKED`.
    New exports: `userConnectionName`, `parseAccountsConfig`, `ACCOUNT_NOT_LINKED`.

- a9746d7: Open-source release. The framework talks to Builduo only when connected (`BUILDUO_CONNECTED`
  or `features.builduo`): the admin channel, Builduo token trust, `ctx.oomol` and `ctx.notify`
  through Builduo are off by default. A runtime other than Workers can supply `ctx` building blocks
  (`BUILDUO_PLATFORM`), which `@builduo/node` uses. New packages: `@builduo/gateway` (OAuth for any
  OpenID Connect provider) and `@builduo/node`.
