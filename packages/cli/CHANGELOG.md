# @builduo/cli

## 0.1.1

### Patch Changes

- 4f7ded2: Open-source release. The framework talks to Builduo only when connected (`BUILDUO_CONNECTED`
  or `features.builduo`): the admin channel, Builduo token trust, `ctx.oomol` and `ctx.notify`
  through Builduo are off by default. A runtime other than Workers can supply `ctx` building blocks
  (`BUILDUO_PLATFORM`), which `@builduo/node` uses. New packages: `@builduo/gateway` (OAuth for any
  OpenID Connect provider) and `@builduo/node`.
- Updated dependencies [4f7ded2]
  - @builduo/gateway-auth@1.0.0
