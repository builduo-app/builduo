import type { Context } from "hono";
import type { ServiceContext } from "./types.js";

/**
 * Pages: HTML routes the app serves at its own URL, outside /api and /mcp. They're public:
 * Builduo's gateway passes them through without signing anyone in, so a page has no `ctx.user`
 * or `ctx.tenant`. Render with Hono (`c.html(<Page />)` with hono/jsx, or `c.html(html\`...\`)`);
 * read data straight from `ctx` (db, storage, ai) instead of calling the app's own API.
 */

/** What a page handler gets: the building blocks, with no caller (pages are public). */
export type PageContext = Omit<ServiceContext, "user" | "tenant">;

export type PageMethod = "GET" | "POST";

export interface PageOptions {
  /** Hono path, e.g. "/", "/play", "/dishes/:slug". Not under the app's own paths (see RESERVED_PAGE_PATHS). */
  path: string;
  /** GET (default) or POST, for a plain HTML form. */
  method?: PageMethod;
  handler: (c: Context, ctx: PageContext) => Response | Promise<Response>;
}

export interface PageDefinition {
  readonly kind: "page";
  path: string;
  method: PageMethod;
  handler: PageOptions["handler"];
}

/** Paths that belong to the app, its gateway and sign-in: no page or static file may use them. */
export const RESERVED_PAGE_PATHS: readonly RegExp[] = [
  /^\/mcp(\/|$)/,
  /^\/api(\/|$)/,
  /^\/openapi\.json$/,
  /^\/doc$/,
  /^\/\.well-known(\/|$)/,
  /^\/oauth(\/|$)/,
  /^\/sign-in(\/|\.html$|$)/,
  /^\/sign-out(\/|\.html$|$)/,
  /^\/__/,
];

export function isReservedPagePath(path: string): boolean {
  return RESERVED_PAGE_PATHS.some((re) => re.test(path));
}

/** A page of the app: `page({ path: "/", handler: (c, ctx) => c.html(<Home />) })`. */
export function page(options: PageOptions): PageDefinition {
  const { path, handler } = options;
  const method = options.method ?? "GET";
  if (typeof path !== "string" || !path.startsWith("/")) {
    throw new Error(`page(): path must start with "/" (got ${JSON.stringify(path)})`);
  }
  if (isReservedPagePath(path)) {
    throw new Error(
      `page(): "${path}" belongs to the app (/mcp, /api, /openapi.json, /doc, /.well-known, /oauth, /sign-in, /sign-out, /__…); pick another path`,
    );
  }
  if (method !== "GET" && method !== "POST") throw new Error(`page(): method must be GET or POST (got ${method})`);
  if (typeof handler !== "function") throw new Error(`page(): "${path}" needs a handler`);
  return { kind: "page", path, method, handler };
}
