# @builduo/gateway

## 0.2.0

### Minor Changes

- a9746d7: `createGateway` takes a `blockToolCalls(app, claims)` hook: while it returns `{ code, message }`,
  every `tools/call` is answered by the gateway with a tool error (`isError`, text
  `<code>: <message>`, plus `structuredContent`) that an AI client passes on, and never reaches the
  app or `onToolCalls`. `tools/list` and every other method still go through; a body it can't read
  is refused rather than forwarded. Exported `blockedReply` and the `ToolCallBlock` type.
