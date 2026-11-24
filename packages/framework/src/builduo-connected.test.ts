import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { AppBuilder } from "./app-builder.js";
import { defineTools, tool } from "./tool.js";
import { signGatewayHeaders } from "./gateway-contract.js";
import { isBuilduoConnected } from "./platform.js";

/**
 * The "Builduo-connected" switch (plan 4.2, spec story 7): off by default, a self-hosted app makes
 * no request to Builduo or OpenConnector. Asserted with a fetch spy at the app's fetch seam: every
 * Builduo setting is present in the env, only the switch differs.
 */
const SECRET = "s".repeat(64);
const BUILDUO_ENV = {
  BUILDUO_GATEWAY_SECRET: SECRET,
  BUILDUO_URL: "https://app.builduo.test",
  JWKS_URL: "https://app.builduo.test/.well-known/jwks.json",
  JWKS_AUDIENCE: "https://invoices.builduo.app",
  API_TOKEN_IDS: "t1",
  WORKER_NAME: "invoices-worker",
  OPEN_CONNECTOR_URL: "https://connector.builduo.test",
  OPEN_CONNECTOR_TOKEN: "oc-runtime-token",
  OPEN_CONNECTOR_CONNECTION: "p123",
};

const seen: { oomol?: boolean; notify?: string } = {};

function buildApp(features: { builduo?: boolean } = {}) {
  const tools = defineTools([
    tool({
      name: "ping",
      description: "Says pong, tries ctx.notify and reports whether ctx.oomol exists",
      input: z.object({}),
      handler: async (_input, ctx) => {
        seen.oomol = ctx.oomol !== undefined;
        try {
          await ctx.notify(ctx.user!, "hello");
          seen.notify = "sent";
        } catch (err) {
          seen.notify = (err as { code?: string }).code ?? String(err);
        }
        return { pong: true };
      },
    }),
  ]);
  return new AppBuilder().build({ modules: [tools], features: { mcp: true, externalApi: true, ...features } }).app;
}

const execCtx = { waitUntil: () => {}, passThroughOnException: () => {}, props: {} } as unknown as ExecutionContext;

async function callTool(app: ReturnType<typeof buildApp>, env: Record<string, unknown>) {
  const headers = await signGatewayHeaders(
    { id: "ps_user", email: "u@example.test", name: "U", scopes: ["mcp:tools"], clientId: "c", tenant: "t" },
    { secret: SECRET, method: "POST", path: "/mcp" },
  );
  return app.fetch(
    new Request("https://invoices.example/mcp", {
      method: "POST",
      headers: { ...headers, "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "ping", arguments: {} } }),
    }),
    env,
    execCtx,
  );
}

afterEach(() => {
  vi.restoreAllMocks();
  seen.oomol = undefined;
  seen.notify = undefined;
});

describe("isBuilduoConnected", () => {
  it("is off unless BUILDUO_CONNECTED is truthy; features.builduo wins over the env", () => {
    expect(isBuilduoConnected({})).toBe(false);
    expect(isBuilduoConnected({ BUILDUO_CONNECTED: "" })).toBe(false);
    expect(isBuilduoConnected({ BUILDUO_CONNECTED: "false" })).toBe(false);
    expect(isBuilduoConnected({ BUILDUO_CONNECTED: "true" })).toBe(true);
    expect(isBuilduoConnected({ BUILDUO_CONNECTED: "1" })).toBe(true);
    expect(isBuilduoConnected({ BUILDUO_CONNECTED: "true" }, { builduo: false })).toBe(false);
    expect(isBuilduoConnected({}, { builduo: true })).toBe(true);
  });
});

describe("Builduo-connected switch off (the default)", () => {
  it("makes no request to Builduo or OpenConnector, while /mcp still verifies the gateway", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response("{}"));
    const app = buildApp();

    // The tool runs (gateway trust is always on) with no ctx.oomol and a notify that says why
    const res = await callTool(app, BUILDUO_ENV);
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("pong");
    expect(seen.oomol).toBe(false);
    expect(seen.notify).toBe("NOT_CONNECTED");

    // Builduo's admin channel doesn't exist
    const health = await app.fetch(new Request("https://invoices.example/api/external/health"), BUILDUO_ENV, execCtx);
    expect(health.status).toBe(404);
    const tools = await app.fetch(
      new Request("https://invoices.example/api/external/tools", { headers: { Authorization: "Bearer eyJhbGciOiJSUzI1NiIsImtpZCI6ImsxIn0.e30.sig" } }),
      BUILDUO_ENV,
      execCtx,
    );
    expect(tools.status).toBe(404);

    // Unsigned /mcp is still refused
    const unsigned = await app.fetch(new Request("https://invoices.example/mcp", { method: "POST", body: "{}" }), BUILDUO_ENV, execCtx);
    expect(unsigned.status).toBe(401);

    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("features.builduo: false keeps it off even when Builduo's env var is set", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response("{}"));
    const app = buildApp({ builduo: false });
    const res = await callTool(app, { ...BUILDUO_ENV, BUILDUO_CONNECTED: "true" });
    expect(res.status).toBe(200);
    expect(seen.notify).toBe("NOT_CONNECTED");
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

describe("ctx.notify with the switch off", () => {
  it("uses the runtime's own notifier when it supplies one, and still calls nothing at Builduo", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response("{}"));
    const sent: unknown[] = [];
    const platform = {
      notify: async (user: unknown, message: unknown) => {
        sent.push({ user, message });
        return { id: "local-1", status: "sent" as const };
      },
    };
    const res = await callTool(buildApp(), { ...BUILDUO_ENV, BUILDEE_PLATFORM: platform });
    expect(await res.text()).toContain("pong");
    expect(seen.notify).toBe("sent");
    expect(sent).toEqual([{ user: expect.objectContaining({ id: "ps_user" }), message: "hello" }]);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("fails with a clear NOT_CONNECTED error without one", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response("{}"));
    const res = await callTool(buildApp(), BUILDUO_ENV);
    expect(await res.text()).toContain("pong");
    expect(seen.notify).toBe("NOT_CONNECTED");
  });
});

describe("Builduo-connected switch on", () => {
  it("serves the admin channel, builds ctx.oomol and notifies through Builduo", async () => {
    const urls: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      urls.push(String(input instanceof Request ? input.url : input));
      return Response.json({ id: "n1" });
    });
    const app = buildApp();
    const env = { ...BUILDUO_ENV, BUILDUO_CONNECTED: "true" };

    const res = await callTool(app, env);
    expect(await res.text()).toContain("pong"); // the tool has finished once its answer is read
    expect(res.status).toBe(200);
    expect(seen.oomol).toBe(true);
    expect(seen.notify).toBe("sent");
    expect(urls).toContain("https://app.builduo.test/api/apps/notify");

    // The admin channel exists and asks for a Builduo token
    const tools = await app.fetch(new Request("https://invoices.example/api/external/tools"), env, execCtx);
    expect(tools.status).toBe(401);
  });
});
