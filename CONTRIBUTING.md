# Contributing

```bash
corepack enable          # pnpm, at the version in package.json
pnpm install
pnpm run build           # packages that ship compiled code
pnpm run typecheck
pnpm run test
```

- One package per folder under `packages/`; each has its own tests next to its code.
- Changes to a published package need a changeset (`pnpm changeset`); see `.changeset/README.md`.
- The gateway header contract lives in `packages/framework/src/gateway-contract.ts`. The gateway
  and `@builduo/gateway-auth` keep generated copies: after changing it, run `pnpm run sync` in
  both and commit the copies (tests fail when they drift).
- `pnpm run check:packed` installs the packed packages into an empty project, as a user would.
- No secrets in code, tests or examples: example env files hold placeholders only
  (`pnpm run audit:env`), and dependencies must have Apache-2.0-compatible licenses
  (`pnpm run audit:licenses`).

By contributing you agree your work is licensed under Apache-2.0.
