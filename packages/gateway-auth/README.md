# @buildee/gateway-auth

For bring-your-own MCP servers hosted on Builduo (official TypeScript SDK, Hono, plain Workers).
Builduo's gateway signs people in and adds signed `X-Builduo-User-*` headers; this checks the
signature so you can trust who is calling.

```ts
import { withBuilduoIdentity } from "@buildee/gateway-auth";

export default {
  fetch: withBuilduoIdentity(async (request, env, user) => {
    // user.id: stable id of this person in this app; user.email, user.name, user.tenant
    return handleMcp(request, { userId: user.id });
  }),
};
```

`BUILDUO_GATEWAY_SECRET` is set on your worker by Builduo at deploy. Requests that didn't come
through the gateway get a 401. Zero dependencies (Web Crypto).

License: Apache-2.0
