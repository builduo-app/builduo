# @builduo/node

## 1.0.0

### Minor Changes

- 4f7ded2: `ctx.connections`: call a connected service's own API through a broker-neutral interface.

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

### Patch Changes

- Updated dependencies [4f7ded2]
- Updated dependencies [4f7ded2]
- Updated dependencies [4f7ded2]
  - @builduo/framework@1.0.0
