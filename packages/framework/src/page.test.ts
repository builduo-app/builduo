import { describe, it, expect } from "vitest";
import { AppBuilder } from "./app-builder.js";
import { defineTools, page } from "./index.js";
import { signGatewayHeaders } from "./gateway-contract.js";

/** Pages: public HTML routes at the app's own URL, served with ctx and no caller. */
const execCtx = { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext;
const SECRET = "c".repeat(64);
const env = { BUILDUO_GATEWAY_SECRET: SECRET, BUILDUO_CONNECTED: "true", JWKS_AUDIENCE: "https://x.builduo.app", MY_KEY: "k" };

function build(pages: ReturnType<typeof page>[]) {
  return new AppBuilder().build({
    name: "pages",
    modules: [defineTools([], { secrets: { MY_KEY: "a key" } })],
    features: { mcp: true, externalApi: false },
    pages,
  }).app;
}

describe("page()", () => {
  it("serves pages with no sign-in, with the building blocks and no caller", async () => {
    const seen: Record<string, unknown> = {};
    const app = build([
      page({
        path: "/",
        handler: (c, ctx) => {
          seen.user = (ctx as any).user;
          seen.tenant = (ctx as any).tenant;
          seen.secret = ctx.secrets.get("MY_KEY");
          return c.html("<h1>Home</h1>");
        },
      }),
      page({ path: "/dishes/:slug", handler: (c) => c.html(`<h1>${c.req.param("slug")}</h1>`) }),
      page({
        path: "/guess",
        method: "POST",
        handler: async (c) => c.html(`<p>${(await c.req.parseBody()).dish}</p>`),
      }),
    ]);

    // Even a signed request carries no caller onto a page
    const signed = await signGatewayHeaders(
      { id: "ps_x", email: "a@b.c", name: "A", scopes: ["mcp:tools"], clientId: "c", tenant: "t" },
      { secret: SECRET, method: "GET", path: "/" },
    );
    const home = await app.fetch(new Request("https://x.builduo.app/", { headers: signed as any }), env, execCtx);
    expect(home.status).toBe(200);
    expect(home.headers.get("content-type")).toMatch(/text\/html/);
    expect(await home.text()).toBe("<h1>Home</h1>");
    expect(seen.user).toBeUndefined();
    expect(seen.tenant).toBeUndefined();

    const dish = await app.fetch(new Request("https://x.builduo.app/dishes/nasi-lemak"), env, execCtx);
    expect(await dish.text()).toBe("<h1>nasi-lemak</h1>");

    const form = await app.fetch(
      new Request("https://x.builduo.app/guess", { method: "POST", body: new URLSearchParams({ dish: "laksa" }) }),
      env,
      execCtx,
    );
    expect(await form.text()).toBe("<p>laksa</p>");
  });

  it("a page in an app without a database only fails if it reads ctx.db", async () => {
    const app = build([
      page({ path: "/ok", handler: (c) => c.text("fine") }),
      page({ path: "/db", handler: (c, ctx) => c.text(String(Boolean(ctx.db))) }),
    ]);
    expect(await (await app.fetch(new Request("https://x.builduo.app/ok"), env, execCtx)).text()).toBe("fine");
    expect((await app.fetch(new Request("https://x.builduo.app/db"), env, execCtx)).status).toBe(500);
  });

  it("refuses the app's own paths, bad methods and duplicates", () => {
    for (const path of ["/mcp", "/api/x", "/openapi.json", "/doc", "/.well-known/x", "/oauth/cb", "/sign-in", "/sign-out", "/__jobs"]) {
      expect(() => page({ path, handler: (c) => c.text("") })).toThrow(/belongs to the app/);
    }
    expect(() => page({ path: "play", handler: (c) => c.text("") })).toThrow(/must start with/);
    expect(() => page({ path: "/x", method: "PUT" as any, handler: (c) => c.text("") })).toThrow(/GET or POST/);
    expect(() => page({ path: "/apidocs", handler: (c) => c.text("") })).not.toThrow();
    const twice = page({ path: "/", handler: (c) => c.text("") });
    expect(() => build([twice, twice])).toThrow(/defined twice/);
    expect(() => build([{ path: "/" } as any])).toThrow(/page\(\{/);
  });
});
