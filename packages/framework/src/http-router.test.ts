import { describe, it, expect } from "vitest";
import { z } from "zod";
import { AppBuilder } from "./app-builder.js";
import { defineTools, openApiDocument, route, tool } from "./index.js";
import { BUILDUO_PRINCIPAL, signGatewayHeaders } from "./gateway-auth.js";

/**
 * Routes under /api (D39), through the app's fetch with gateway-signed headers, the only way a
 * request reaches an app. The app trusts nothing else: no token, no unsigned caller.
 */
const SECRET = "b".repeat(64);
const ORIGIN = "https://invoices-k3f9.builduo.app";
const person = {
  id: "ps_routetest00000000000000000000",
  email: "ana@client.example",
  name: "Ana",
  scopes: ["mcp:tools", "invoices:write"],
  clientId: "frontend_1",
  tenant: "tenant-1",
};
const execCtx = { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext;
const env = {
  BUILDUO_GATEWAY_SECRET: SECRET,
  BUILDUO_CONNECTED: "true",
  JWKS_AUDIENCE: ORIGIN,
  JWKS_ISSUER: "https://builduo.example",
};

const invoices = defineTools([
  tool({
    name: "list_invoices",
    description: "List the caller's invoices. Set unpaidOnly to hide paid ones.",
    input: z.object({ unpaidOnly: z.boolean().optional(), limit: z.number().int().optional() }),
    output: z.object({ owner: z.string(), tenant: z.string(), unpaidOnly: z.boolean(), limit: z.number() }),
    route: { method: "GET", path: "/invoices" },
    handler: async (input, ctx) => ({
      owner: ctx.user!.id,
      tenant: ctx.tenant!.id,
      unpaidOnly: input.unpaidOnly ?? false,
      limit: input.limit ?? 10,
    }),
  }),
  tool({
    name: "add_invoice",
    description: "Record an invoice",
    input: z.object({ client: z.string().min(1), amount: z.number().positive() }),
    scopes: ["invoices:write"],
    route: { method: "POST", path: "/invoices" },
    handler: async (input, ctx) => ({ ...input, owner: ctx.user!.id, ui: { type: "card" } }),
  }),
  tool({
    name: "get_invoice",
    description: "One invoice",
    input: z.object({ id: z.number().int() }),
    route: { method: "GET", path: "/invoices/{id}" },
    handler: async (input) => ({ id: input.id }),
  }),
  route({
    name: "telegram_webhook",
    description: "Telegram calls this",
    public: true,
    method: "POST",
    path: "/telegram/webhook",
    input: z.object({ update_id: z.number() }),
    handler: async (input, ctx) => ({ got: input.update_id, signedIn: ctx.user !== undefined }),
  }),
]);

function build() {
  return new AppBuilder().build({ name: "Invoices", modules: [invoices], features: { mcp: true, externalApi: true } }).app;
}

async function call(
  method: string,
  path: string,
  opts: { body?: unknown; sign?: false | typeof person | { principal: string }; query?: string; at?: number } = {},
) {
  const headers: Record<string, string> = {};
  if (opts.body !== undefined) headers["Content-Type"] = "application/json";
  if (opts.sign !== false) {
    const who = opts.sign && "principal" in opts.sign
      ? { id: "builduo-user-1", email: "", name: "", scopes: [], clientId: "", tenant: "tenant-1", principal: opts.sign.principal }
      : (opts.sign ?? person);
    Object.assign(headers, await signGatewayHeaders(who, { secret: SECRET, method, path, now: opts.at }));
  }
  const res = await build().fetch(
    new Request(`${ORIGIN}${path}${opts.query ?? ""}`, {
      method,
      headers,
      ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
    }),
    env as unknown as CloudflareBindings,
    execCtx,
  );
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null, headers: res.headers };
}

async function toolCall(name: string, args: unknown) {
  const headers = await signGatewayHeaders(person, { secret: SECRET, method: "POST", path: "/mcp" });
  const res = await build().fetch(
    new Request(`${ORIGIN}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", ...headers },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
    }),
    env as unknown as CloudflareBindings,
    execCtx,
  );
  const text = await res.text();
  const json = text.startsWith("{") ? JSON.parse(text) : JSON.parse(text.split("\n").find((l) => l.startsWith("data: "))!.slice(6));
  return json.result;
}

describe("routes under /api", () => {
  it("gives a route the same caller as its tool", async () => {
    const viaRoute = await call("GET", "/api/invoices", { query: "?unpaidOnly=true&limit=5" });
    expect(viaRoute.status).toBe(200);
    expect(viaRoute.body).toEqual({ owner: person.id, tenant: "tenant-1", unpaidOnly: true, limit: 5 });

    const viaTool = await toolCall("list_invoices", { unpaidOnly: true, limit: 5 });
    expect(viaTool.structuredContent).toEqual(viaRoute.body);
  });

  it("reads JSON bodies and path parameters, and drops the MCP-only ui field", async () => {
    const added = await call("POST", "/api/invoices", { body: { client: "Acme", amount: 120 } });
    expect(added).toMatchObject({ status: 200, body: { client: "Acme", amount: 120, owner: person.id } });
    expect(added.body).not.toHaveProperty("ui");

    const one = await call("GET", "/api/invoices/42");
    expect(one).toMatchObject({ status: 200, body: { id: 42 } });
  });

  it("answers validation errors in the error envelope", async () => {
    const bad = await call("POST", "/api/invoices", { body: { client: "", amount: -1 } });
    expect(bad.status).toBe(400);
    expect(bad.body.error).toBe("VALIDATION_ERROR");
    expect(bad.body.details.map((d: any) => d.field).sort()).toEqual(["amount", "client"]);
  });

  it("refuses requests the gateway didn't sign: missing, forged and stale", async () => {
    const missing = await call("GET", "/api/invoices", { sign: false });
    expect(missing).toMatchObject({ status: 401, body: { error: "UNAUTHORIZED" } });

    const headers = await signGatewayHeaders(person, { secret: "c".repeat(64), method: "GET", path: "/api/invoices" });
    const forged = await build().fetch(new Request(`${ORIGIN}/api/invoices`, { headers }), env as unknown as CloudflareBindings, execCtx);
    expect(forged.status).toBe(401);

    const stale = await call("GET", "/api/invoices", { at: Date.now() - 5 * 60_000 });
    expect(stale.status).toBe(401);

    // A signature for one route doesn't open another
    const other = await signGatewayHeaders(person, { secret: SECRET, method: "GET", path: "/api/invoices" });
    const replayed = await build().fetch(new Request(`${ORIGIN}/api/invoices/1`, { headers: other }), env as unknown as CloudflareBindings, execCtx);
    expect(replayed.status).toBe(401);
  });

  it("refuses a caller without the route's scopes, even when the gateway let it through", async () => {
    const reader = { ...person, scopes: ["mcp:tools"] };
    const refused = await call("POST", "/api/invoices", { body: { client: "Acme", amount: 10 }, sign: reader });
    expect(refused.status).toBe(403);
    expect(refused.body).toMatchObject({ error: "INSUFFICIENT_SCOPE" });
    expect(refused.body.message).toContain("invoices:write");

    expect((await call("GET", "/api/invoices", { sign: reader })).status).toBe(200);
    expect((await call("POST", "/api/invoices", { body: { client: "Acme", amount: 10 } })).status).toBe(200);
  });

  it("serves public routes without a signature, and without a caller", async () => {
    const res = await call("POST", "/api/telegram/webhook", { body: { update_id: 7 }, sign: false });
    expect(res).toMatchObject({ status: 200, body: { got: 7, signedIn: false } });
  });

  it("refuses Builduo's principal on people's routes", async () => {
    const res = await call("GET", "/api/invoices", { sign: { principal: BUILDUO_PRINCIPAL } });
    expect(res.status).toBe(401);
  });

  it("answers unknown /api paths with NOT_FOUND and sends no CORS headers on /api", async () => {
    const res = await call("GET", "/api/nothing-here");
    expect(res).toMatchObject({ status: 404, body: { error: "NOT_FOUND" } });
    const listed = await call("GET", "/api/invoices");
    expect(listed.headers.get("access-control-allow-origin")).toBeNull();
    const preflight = await build().fetch(new Request(`${ORIGIN}/api/invoices`, { method: "OPTIONS" }), env as unknown as CloudflareBindings, execCtx);
    expect(preflight.headers.get("access-control-allow-origin")).toBeNull();
  });
});

describe("Builduo's admin channel", () => {
  it("accepts only the builduo principal", async () => {
    const admin = await call("GET", "/api/external/health", { sign: { principal: BUILDUO_PRINCIPAL } });
    expect(admin).toMatchObject({ status: 200, body: { ok: true } });

    const asPerson = await call("GET", "/api/external/health");
    expect(asPerson.status).toBe(401);
    const unsigned = await call("GET", "/api/external/health", { sign: false });
    expect(unsigned.status).toBe(401);
    const otherPrincipal = await call("GET", "/api/external/health", { sign: { principal: "someone" } });
    expect(otherPrincipal.status).toBe(401);
  });
});

describe("/openapi.json", () => {
  const doc = async () => (await call("GET", "/openapi.json", { sign: false })).body;

  it("is public, aliased at /doc, and the same on every build", async () => {
    const a = await doc();
    expect(a.openapi).toBe("3.1.0");
    expect((await call("GET", "/doc", { sign: false })).body).toEqual(a);
    expect(await doc()).toEqual(a);
  });

  it("names the server, the OAuth flow and the API-token scheme", async () => {
    const d = await doc();
    expect(d.servers).toEqual([{ url: ORIGIN }]);
    const flow = d.components.securitySchemes.oauth2.flows.authorizationCode;
    expect(flow.authorizationUrl).toBe("https://builduo.example/oauth/authorize");
    expect(flow.tokenUrl).toBe("https://builduo.example/oauth/token");
    expect(flow.scopes).toHaveProperty("invoices:write");
    expect(d.components.securitySchemes.bearer).toMatchObject({ type: "http", scheme: "bearer" });
    expect(d.components.schemas.Error.properties).toHaveProperty("error");
  });

  it("gives each operation a stable id, its description, security, errors and tool", async () => {
    const d = await doc();
    const list = d.paths["/api/invoices"].get;
    expect(list.operationId).toBe("listInvoices");
    expect(list.description).toMatch(/caller's invoices/);
    expect(list.security).toEqual([{ oauth2: [] }, { bearer: [] }]);
    expect(list["x-builduo-tool"]).toBe("list_invoices");
    expect(Object.keys(list.responses).sort()).toEqual(["200", "400", "401", "402", "403", "404", "429", "500"]);
    expect(list.parameters.map((p: any) => p.name).sort()).toEqual(["limit", "unpaidOnly"]);

    const add = d.paths["/api/invoices"].post;
    expect(add.operationId).toBe("addInvoice");
    expect(add.security[0]).toEqual({ oauth2: ["invoices:write"] });
    expect(add.requestBody.content["application/json"].schema.properties).toHaveProperty("amount");

    expect(d.paths["/api/invoices/{id}"].get.parameters.find((p: any) => p.in === "path").name).toBe("id");

    const hook = d.paths["/api/telegram/webhook"].post;
    expect(hook.security).toEqual([]);
    expect(hook["x-builduo-tool"]).toBeUndefined();
    expect(hook.responses).not.toHaveProperty("401");
  });

  it("is what openApiDocument prints from the config alone, apart from what the env adds", async () => {
    const served = await doc();
    const printed = openApiDocument({ name: "Invoices", modules: [invoices] });
    expect(printed.paths).toEqual(served.paths);
    expect(printed.servers).toBeUndefined();
    expect(printed.components.securitySchemes.oauth2).toBeUndefined();
  });

  it("never documents the admin channel, and leaves out what the app doesn't know", async () => {
    const d = await doc();
    expect(Object.keys(d.paths).some((p) => p.startsWith("/api/external"))).toBe(false);

    const bare = await new AppBuilder()
      .build({ modules: [invoices], features: { mcp: true } })
      .app.fetch(new Request(`${ORIGIN}/openapi.json`), { BUILDUO_GATEWAY_SECRET: SECRET } as unknown as CloudflareBindings, execCtx);
    const b = (await bare.json()) as any;
    expect(b.servers).toBeUndefined();
    expect(b.components.securitySchemes.oauth2).toBeUndefined();
    expect(b.paths["/api/invoices"].post.security).toEqual([{ bearer: [] }]);
  });
});

describe("route definitions", () => {
  const input = z.object({ id: z.string() });
  const handler = async () => ({});

  it("refuse reserved paths, missing parameters, bad paths and public tools", () => {
    expect(() => route({ name: "x", description: "d", method: "GET", path: "/external/x", input, handler })).toThrow(/reserved/);
    expect(() => route({ name: "x", description: "d", method: "GET", path: "/items/{other}", input, handler })).toThrow(/isn't a field/);
    expect(() => route({ name: "x", description: "d", method: "GET", path: "/api/items", input, handler })).toThrow(/added for you/);
    expect(() => route({ name: "x", description: "d", method: "GET", path: "items", input, handler })).toThrow(/without \/api/);
    expect(() =>
      tool({ name: "x", description: "d", input, handler, route: { method: "GET", path: "/x", public: true } as any }),
    ).toThrow(/can't have a public route/);
    expect(() => route({ name: "x", description: "d", method: "POST", path: "/x", public: true, scopes: ["a:b"], input, handler })).toThrow(
      /can't require scopes/,
    );
  });

  it("refuse two routes on one method and path, and two names with one operation id", () => {
    const a = route({ name: "a", description: "d", method: "GET", path: "/items/{id}", input, handler });
    const b = route({ name: "b", description: "d", method: "GET", path: "/items/{id}", input, handler });
    expect(() => new AppBuilder().build({ modules: [defineTools([a, b])], features: {} })).toThrow(/both serve GET \/api\/items/);

    const c = route({ name: "get_item", description: "d", method: "GET", path: "/c/{id}", input, handler });
    const d = route({ name: "get-item", description: "d", method: "GET", path: "/d/{id}", input, handler });
    expect(() => new AppBuilder().build({ modules: [defineTools([c, d])], features: {} })).toThrow(/operation id "getItem"/);
  });
});
