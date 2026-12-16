---
"@builduo/framework": minor
"create-builduo-app": minor
"@builduo/cli": minor
---

Pages. `page({ path, method?, handler: (c, ctx) => c.html(<Page />) })` serves public HTML routes at the app's URL, rendered with Hono's JSX, with the building blocks on `ctx` and no caller (pages are public). List them in `pages` on `AppBuilder.build`; the app's own paths (`/mcp`, `/api`, `/openapi.json`, `/doc`, `/.well-known`, `/oauth`, `/sign-in`, `/sign-out`, `/__…`) are refused. New apps get `src/pages.tsx` with a home page, `public/style.css` for the pages' look, and a "Pages" section in AGENTS.md (design direction kept in `DESIGN.md`). `builduo self-host` refuses static files in `public/` at the app's own paths before it changes anything.
