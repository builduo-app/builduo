---
"@builduo/framework": minor
---

`ctx.notify` and `ctx.oomol` for teams (Builduo 6.4 and 6.5).

- `ctx.notify({ channel: "ops" }, message)` posts to a team channel set up in Builduo (a Slack
  channel or a webhook). Notifications to a person go by email or Slack, as they chose; the result
  has `via`.
- `ctx.oomol` acts as the caller's own linked account for services the project sets to "each
  user's own account" (`OPEN_CONNECTOR_ACCOUNTS`). A caller without one gets a `ConnectorError`
  with code `account_not_linked` and a link; MCP tools report it as `ACCOUNT_NOT_LINKED`.
  New exports: `userConnectionName`, `parseAccountsConfig`, `ACCOUNT_NOT_LINKED`.
