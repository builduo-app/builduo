import { describe, it, expect, vi } from "vitest";
import { z } from "zod";
import { AppBuilder } from "./app-builder.js";
import { defineTools, tool } from "./index.js";
import { signGatewayHeaders } from "./gateway-auth.js";

/**
 * The public API seam (plan 3.1): an app built with tool()/defineTools, called through its fetch
 * on /mcp with gateway-signed headers, exactly as the gateway reaches it in production.
 */
const SECRET = "a".repeat(64);
const identity = {
  id: "ps_tooltest000000000000000000000",
  email: "ana@client.example",
  name: "Ana",
  scopes: ["mcp:tools", "invoices:write"],
  clientId: "mcp_client",
  tenant: "tenant-1",
};
const execCtx = { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext;

const tools = defineTools(
  [
    tool({
      name: "add_invoice",
      description: "Record an invoice for a client",
      input: z.object({ client: z.string().min(1), amount: z.number().positive() }),
      output: z.object({ client: z.string(), amount: z.number(), owner: z.string(), tenant: z.string() }),
      scopes: ["invoices:write"],
      handler: async (input, ctx) => ({
        client: input.client,
        amount: input.amount,
        owner: ctx.user!.id,
        tenant: ctx.tenant!.id,
      }),
    }),
    tool({
      name: "list_invoices",
      description: "List invoices",
      input: z.object({}),
      handler: async (_input, ctx) => ctx.db,
    }),
    tool({
      name: "charge",
      description: "Uses a secret",
      input: z.object({}),
      handler: async (_input, ctx) => ({
        key: ctx.secrets.require("STRIPE_KEY").slice(0, 3),
        optional: ctx.secrets.get("NOT_SET") ?? null,
      }),
    }),
  ],
  { secrets: { STRIPE_KEY: "Stripe API key" } },
);

function app() {
  return new AppBuilder().build({ modules: [tools], features: { mcp: true, externalApi: false } }).app;
}

async function rpc(method: string, params: unknown, env: Record<string, unknown> = {}) {
  const headers = await signGatewayHeaders(identity, { secret: SECRET, method: "POST", path: "/mcp" });
  const res = await app().fetch(
    new Request("https://invoices-k3f9.builduo.app/mcp", {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", ...headers },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    }),
    { BUILDUO_GATEWAY_SECRET: SECRET, ...env } as unknown as CloudflareBindings,
    execCtx,
  );
  expect(res.status).toBe(200);
  const text = await res.text();
  const json = text.startsWith("{")
    ? JSON.parse(text)
    : JSON.parse(text.split("\n").find((l) => l.startsWith("data: "))!.slice(6));
  return json.result;
}

describe("tool() and defineTools()", () => {
  it("lists tools with their input and output schemas", async () => {
    const { tools: listed } = await rpc("tools/list", {});
    const add = listed.find((t: any) => t.name === "add_invoice");
    expect(add.description).toBe("Record an invoice for a client");
    expect(add.inputSchema.properties).toHaveProperty("client");
    expect(add.inputSchema.required).toEqual(["client", "amount"]);
    expect(add.outputSchema.properties).toHaveProperty("owner");
    const list = listed.find((t: any) => t.name === "list_invoices");
    expect(list.outputSchema).toBeUndefined();
  });

  it("validates input and returns output, with ctx.user and ctx.tenant from the gateway", async () => {
    const result = await rpc("tools/call", { name: "add_invoice", arguments: { client: "Acme", amount: 120 } });
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toEqual({ client: "Acme", amount: 120, owner: identity.id, tenant: "tenant-1" });
    expect(JSON.parse(result.content[0].text)).toEqual(result.structuredContent);

    const bad = await rpc("tools/call", { name: "add_invoice", arguments: { client: "Acme", amount: -5 } });
    expect(bad.isError).toBe(true);
    expect(JSON.stringify(bad.content)).toMatch(/amount/);
  });

  it("says how to get a database when a tool reads ctx.db without one", async () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    const result = await rpc("tools/call", { name: "list_invoices", arguments: {} });
    spy.mockRestore();
    expect(result.isError).toBe(true);
    const body = JSON.parse(result.content[0].text);
    expect(body.message).toMatch(/but the app has no database/);
    expect(body.message).toMatch(/added automatically/);
  });

  it("reads declared secrets and says where to set a missing one", async () => {
    const ok = await rpc("tools/call", { name: "charge", arguments: {} }, { STRIPE_KEY: "sk_test_123" });
    expect(JSON.parse(ok.content[0].text)).toEqual({ key: "sk_", optional: null });

    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    const missing = await rpc("tools/call", { name: "charge", arguments: {} });
    spy.mockRestore();
    expect(missing.isError).toBe(true);
    expect(missing.content[0].text).toMatch(/STRIPE_KEY isn't set.*builduo secrets set STRIPE_KEY/);
  });

  it("builds one `tools` module with secrets declared for Builduo's checks", () => {
    expect(tools.name).toBe("tools");
    expect(tools.env).toEqual([{ name: "STRIPE_KEY", type: "secret", description: "Stripe API key", required: true }]);
    expect(tools.services.map((s) => s.exposure.mcp!.name)).toEqual(["add_invoice", "list_invoices", "charge"]);
    expect(tools.services[0].exposure.mcp!.scopes).toEqual(["invoices:write"]);
  });

  it("refuses bad names, missing descriptions and duplicate tools", () => {
    const base = { description: "x", input: z.object({}), handler: async () => ({}) };
    expect(() => tool({ ...base, name: "add invoice" })).toThrow(/valid tool name/);
    expect(() => tool({ ...base, name: "ok", description: " " })).toThrow(/needs a description/);
    expect(() => defineTools([tool({ ...base, name: "a" }), tool({ ...base, name: "a" })])).toThrow(/two tools/);
  });

  it("keeps platform settings out of ctx.secrets", async () => {
    const { createSecrets } = await import("./context.js");
    const secrets = createSecrets({ BUILDUO_GATEWAY_SECRET: "x", DATABASE_URL: "postgres://", MY_KEY: "v" });
    expect(secrets.get("MY_KEY")).toBe("v");
    expect(() => secrets.get("BUILDUO_GATEWAY_SECRET")).toThrow(/managed by Builduo/);
    expect(() => secrets.get("DATABASE_URL")).toThrow(/managed by Builduo/);
  });
});

describe("tool() scopes", () => {
  const base = { name: "t", description: "d", input: z.object({}), handler: async () => ({}) };
  it("refuses scope names a token can't carry, and the base scope", () => {
    for (const bad of ["has space", 'quote"', "", "mcp:tools"]) {
      expect(() => tool({ ...base, scopes: [bad] }), bad).toThrow(/invalid scope/);
    }
  });
  it("keeps each scope once", () => {
    expect(tool({ ...base, scopes: ["a:r", "a:r", "b.w"] }).exposure.mcp!.scopes).toEqual(["a:r", "b.w"]);
  });
});
