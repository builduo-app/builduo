# @builduo/cli

`builduo`: develop Builduo MCP servers locally, host them on Builduo, or self-host them on your
own Cloudflare account.

```bash
npm create builduo-app@latest my-tools && cd my-tools
npx builduo dev          # local server + gateway stand-in with a test user; ctx.notify is printed
npx builduo login        # browser sign-in to Builduo (OAuth + PKCE)
npx builduo link <id>    # connect this folder to a project made from Claude and download its code
npx builduo deploy       # ship this folder to Builduo; the first deploy picks the app's permanent URL
npx builduo pull         # get the latest revision (conflicts saved as <file>.remote, never merged)
npx builduo secrets set STRIPE_KEY   # prompted, never echoed
npx builduo logs --follow
```

Self-hosting, no Builduo (see [docs/self-hosting.md](https://github.com/builduo-app/builduo/blob/main/docs/self-hosting.md)):

```bash
npx builduo self-host                 # gateway + sign-in (+ the app's Postgres) for this Workers app, then deploy
npx builduo self-host --check         # verify the deployment against builduo.self-host.json
npx builduo issuer users              # who has signed in
npx builduo issuer revoke ada@acme.com
npx builduo issuer keygen             # a new ES256 key for ISSUER_SIGNING_KEY (rotation)
```

Set `BUILDUO_URL` (or `--url`) to use another Builduo. Credentials live in
`~/.config/builduo/credentials.json` (mode 600); revoke CLI sessions in the Builduo dashboard.

License: Apache-2.0
