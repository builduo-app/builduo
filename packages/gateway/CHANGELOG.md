# @builduo/gateway

## 0.8.0

### Patch Changes

- c7358af: A gateway that has just started answers requests that arrive together. Before, all but the first could get a 503, "Cannot verify tokens right now", while the signing keys were being fetched.

## 0.2.0

### Minor Changes

- a9746d7: `createGateway` takes a `blockToolCalls(app, claims)` hook: while it returns `{ code, message }`,
  every `tools/call` is answered by the gateway with a tool error (`isError`, text
  `<code>: <message>`, plus `structuredContent`) that an AI client passes on, and never reaches the
  app or `onToolCalls`. `tools/list` and every other method still go through; a body it can't read
  is refused rather than forwarded. Exported `blockedReply` and the `ToolCallBlock` type.
