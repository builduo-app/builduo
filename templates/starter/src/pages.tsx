/**
 * The app's pages: public HTML at the app's URL, rendered with Hono's JSX. Anyone can open them
 * (no sign-in, so no ctx.user): show nothing private here. Read data straight from ctx
 * (ctx.db, ctx.storage) when a page needs it. Styles live in public/style.css; DESIGN.md, when
 * the project has one, is the design direction every page follows.
 */
import type { Child } from "hono/jsx";
import { raw } from "hono/html";
import { page } from "@builduo/framework";

function Layout(props: { title: string; children: Child }) {
  return (
    <>
      {raw("<!doctype html>")}
      <html lang="en">
        <head>
          <meta charset="utf-8" />
          <meta name="viewport" content="width=device-width, initial-scale=1" />
          <title>{props.title}</title>
          <link rel="stylesheet" href="/style.css" />
        </head>
        <body>
          <main>{props.children}</main>
        </body>
      </html>
    </>
  );
}

export default [
  page({
    path: "/",
    handler: (c) =>
      c.html(
        <Layout title="Hello">
          <h1>Hello!</h1>
          <p>This app's tools are served at <code>{new URL("/mcp", c.req.url).href}</code>.</p>
        </Layout>,
      ),
  }),
];
