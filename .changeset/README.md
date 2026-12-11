# Changesets

Every pull request that changes a published package adds a changeset:

```bash
pnpm changeset
```

Pick the packages, the kind of change (patch, minor; we're at 0.x, so breaking changes are
minor) and write one or two sentences for the changelog. On `main`, the release workflow opens a
"Version packages" pull request that bumps versions and writes each package's CHANGELOG.md;
merging it publishes to npm.
