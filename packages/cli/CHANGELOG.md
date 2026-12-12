# @builduo/cli

## 0.1.2

### Patch Changes

- fc7e6c0: The project guide (AGENTS.md) has a "Self-hosted apps" section for projects set up with
  `builduo self-host`: redeploying, sign-in and revoking people, what needs Builduo, secrets, logs
  and database migrations. The template README covers migrations and redeploying when self-hosted;
  the CLI README lists `builduo deploy` and links the self-hosting guide.

## 0.1.1

### Patch Changes

- a9746d7: Open-source release. The framework talks to Builduo only when connected (`BUILDUO_CONNECTED`
  or `features.builduo`): the admin channel, Builduo token trust, `ctx.oomol` and `ctx.notify`
  through Builduo are off by default. A runtime other than Workers can supply `ctx` building blocks
  (`BUILDUO_PLATFORM`), which `@builduo/node` uses. New packages: `@builduo/gateway` (OAuth for any
  OpenID Connect provider) and `@builduo/node`.
- Updated dependencies [a9746d7]
  - @builduo/gateway-auth@0.2.0
