import { describe, it, expect } from "vitest";
import { z } from "zod";
import { AppBuilder } from "./app-builder.js";
import { defineModule, defineService } from "./index.js";
import { signGatewayHeaders, SIGNATURE_WINDOW_SECONDS } from "./gateway-auth.js";
import type { ServiceContext } from "./types.js";

/**
 * The gateway contract from the app's side (contract §6), through the built app's fetch on /mcp:
 * signed headers become ctx.user and ctx.tenant; anything unsigned, tampered or stale is refused.
 * The app here has no DATABASE_URL — tools without data need no database.
 */
const SECRET = "c".repeat(64);
const PREVIOUS = "d".repeat(64);
const TENANT = "11111111-2222-3333-4444-555555555555";

const identity = {
  id: "ps_abcdefghijklmnopqrstuvwxyz012345",
  email: "ana@client.example",
  name: "Ana Núñez",
  scopes: ["mcp:tools"],
  clientId: "mcp_client",
  tenant: TENANT,
};

function buildApp() {
  const whoami = defineService({
    inputSchema: z.object({}),
    outputSchema: z.object({}).passthrough(),
    exposure: { mcp: { name: "whoami", description: "Who is calling" } },
    handler: async (ctx: ServiceContext) => ({
      user: ctx.user
        ? {
            id: ctx.user.id,
            email: ctx.user.email,
            name: ctx.user.name,
            authSource: ctx.user.authSource,
            scopes: ctx.user.scopes,
            clientId: ctx.user.clientId,
          }
        : null,
      tenant: ctx.tenant ?? null,
      hasDb: (() => {
        try {
          return !!ctx.db;
        } catch {
          return false;
        }
      })(),
    }),
  });
  return new AppBuilder().build({
    modules: [defineModule({ name: "tools", env: [], dependencies: [], services: [whoami] })],
    features: { mcp: true, externalApi: true },
  }).app;
}

const execCtx = { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext;

function env(extra: Record<string, unknown> = {}) {
  return { BUILDUO_GATEWAY_SECRET: SECRET, BUILDUO_GATEWAY_SECRET_PREVIOUS: "none", ...extra } as unknown as CloudflareBindings;
}

const callBody = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "whoami", arguments: {} } });

async function callMcp(headers: Record<string, string>, environment = env(), body = callBody) {
  const app = buildApp();
  const res = await app.fetch(
    new Request("https://invoices-k3f9.builduo.app/mcp", {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", ...headers },
      body,
    }),
    environment,
    execCtx,
  );
  return res;
}

async function toolResult(res: Response) {
  const text = await res.text();
  const json = text.startsWith("{")
    ? JSON.parse(text)
    : JSON.parse(text.split("\n").find((l) => l.startsWith("data: "))!.slice(6));
  return JSON.parse(json.result.content[0].text);
}

describe("gateway authentication on /mcp", () => {
  it("turns signed headers into ctx.user (pairwise id) and ctx.tenant", async () => {
    const headers = await signGatewayHeaders(identity, { secret: SECRET, method: "POST", path: "/mcp" });
    const res = await callMcp(headers);
    expect(res.status).toBe(200);
    const out = await toolResult(res);
    expect(out.user).toEqual({
      id: identity.id,
      email: identity.email,
      name: "Ana Núñez",
      authSource: "gateway",
      scopes: ["mcp:tools"],
      clientId: "mcp_client",
    });
    expect(out.tenant).toEqual({ id: TENANT });
    expect(out.hasDb).toBe(false);
  });

  it("accepts the previous secret during a rotation", async () => {
    const headers = await signGatewayHeaders(identity, { secret: PREVIOUS, method: "POST", path: "/mcp" });
    const res = await callMcp(headers, env({ BUILDUO_GATEWAY_SECRET_PREVIOUS: PREVIOUS }));
    expect(res.status).toBe(200);
    expect((await toolResult(res)).user.id).toBe(identity.id);
  });

  it("rejects a request with no gateway headers (someone reaching the worker directly)", async () => {
    const res = await callMcp({ Authorization: "Bearer whatever" });
    expect(res.status).toBe(401);
  });

  it("rejects headers changed after signing", async () => {
    const headers = await signGatewayHeaders(identity, { secret: SECRET, method: "POST", path: "/mcp" });
    for (const [name, value] of [
      ["x-builduo-user-id", "ps_someoneelse0000000000000000000"],
      ["x-builduo-tenant", "another-tenant"],
      ["x-builduo-user-email", "boss@client.example"],
      ["x-builduo-scopes", "mcp:tools admin"],
    ]) {
      const res = await callMcp({ ...headers, [name]: value });
      expect(res.status, name).toBe(401);
    }
  });

  it("rejects a signature made with another secret", async () => {
    const headers = await signGatewayHeaders(identity, { secret: "e".repeat(64), method: "POST", path: "/mcp" });
    expect((await callMcp(headers)).status).toBe(401);
  });

  it("rejects a signature for another path or method (no cross-request replay)", async () => {
    const otherPath = await signGatewayHeaders(identity, { secret: SECRET, method: "POST", path: "/api/x" });
    expect((await callMcp(otherPath)).status).toBe(401);
    const otherMethod = await signGatewayHeaders(identity, { secret: SECRET, method: "GET", path: "/mcp" });
    expect((await callMcp(otherMethod)).status).toBe(401);
  });

  it("rejects stale (or future) signatures outside the time window", async () => {
    const old = await signGatewayHeaders(identity, {
      secret: SECRET,
      method: "POST",
      path: "/mcp",
      now: Date.now() - (SIGNATURE_WINDOW_SECONDS + 5) * 1000,
    });
    expect((await callMcp(old)).status).toBe(401);
    const future = await signGatewayHeaders(identity, {
      secret: SECRET,
      method: "POST",
      path: "/mcp",
      now: Date.now() + (SIGNATURE_WINDOW_SECONDS + 5) * 1000,
    });
    expect((await callMcp(future)).status).toBe(401);
  });

  it("fails closed when the app has no gateway secret", async () => {
    const headers = await signGatewayHeaders(identity, { secret: SECRET, method: "POST", path: "/mcp" });
    const res = await callMcp(headers, {} as CloudflareBindings);
    expect(res.status).toBe(401);
  });

  it("serves no OAuth metadata of its own (the gateway does)", async () => {
    const app = buildApp();
    const res = await app.fetch(
      new Request("https://invoices-k3f9.builduo.app/.well-known/oauth-authorization-server"),
      env(),
      execCtx,
    );
    expect(res.status).toBe(404);
  });
});

describe("one contract on both sides", () => {
  it("headers signed by the dispatch worker are accepted by the framework's /mcp", async () => {
    // The gateway's own signing code (v2-projects/dispatch-worker/src/signing.ts)
    const { applyIdentity } = await import("../../../dispatch-worker/src/signing.js");
    const headers = new Headers({
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      Authorization: "Bearer stripped-by-the-gateway",
      "X-Builduo-User-Id": "ps_forged",
    });
    await applyIdentity(headers, identity, { secret: SECRET, method: "POST", path: "/mcp" });
    expect(headers.get("authorization")).toBeNull();

    const res = await buildApp().fetch(
      new Request("https://invoices-k3f9.builduo.app/mcp", { method: "POST", headers, body: callBody }),
      env(),
      execCtx,
    );
    expect(res.status).toBe(200);
    const out = await toolResult(res);
    expect(out.user.id).toBe(identity.id);
    expect(out.user.name).toBe("Ana Núñez");
    expect(out.tenant).toEqual({ id: TENANT });
  });
});
