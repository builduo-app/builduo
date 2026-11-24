# @buildee/cli

`buildee`: develop Buildee MCP servers locally and host them on Builduo.

```bash
npm create buildee-app@latest my-tools && cd my-tools
npx buildee dev          # local server + gateway stand-in with a test user; ctx.notify is printed
npx buildee login        # browser sign-in to Builduo (OAuth + PKCE)
npx buildee link <id>    # connect this folder to a project made from Claude and download its code
npx buildee pull         # get the latest revision (conflicts saved as <file>.remote, never merged)
npx buildee secrets set STRIPE_KEY   # prompted, never echoed
npx buildee logs --follow
```

`buildee deploy` is coming: it needs Builduo's deploy-from-bundle.

Set `BUILDUO_URL` (or `--url`) to use another Builduo. Credentials live in
`~/.config/buildee/credentials.json` (mode 600); revoke CLI sessions in the Builduo dashboard.

License: Apache-2.0
