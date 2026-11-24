import { afterEach, describe, it, expect, vi } from "vitest";
import { z } from "zod";
import { AppBuilder } from "./app-builder.js";
import { createServiceContext } from "./context.js";
import { defineModule, defineService } from "./index.js";
import { signGatewayHeaders } from "./gateway-auth.js";
import type { ServiceContext } from "./types.js";

/**
 * D29: ctx.oomol is the project's connected accounts, built from worker secrets, for every
 * call — through the gateway on /mcp, and with no caller at all (cron, queue).
 */
const SECRET = "c".repeat(64);
const OC = {
  BUILDUO_CONNECTED: "true",
  OPEN_CONNECTOR_URL: "https://oc.example",
  OPEN_CONNECTOR_TOKEN: "rt_project_token",
  OPEN_CONNECTOR_CONNECTION: "p11112222333344445555666677778888",
};
const execCtx = { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext;

/** Record what the OpenConnector client sends. */
function captureFetch() {
  const calls: { url: string; init: RequestInit | undefined }[] = [];
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: typeof input === "string" ? input : input instanceof URL ? input.href : input.url, init });
    return Response.json({ data: { ok: true }, executionId: "x", actionId: "github.get_user" });
  });
  return calls;
}

function sent(call: { url: string; init: RequestInit | undefined }) {
  const headers = new Headers(call.init?.headers);
  return `${call.url} ${JSON.stringify(Object.fromEntries(headers))} ${String(call.init?.body ?? "")}`;
}

afterEach(() => vi.unstubAllGlobals());

describe("ctx.oomol uses the project's connected accounts", () => {
  it("is built from the worker secrets, with no caller (cron/queue)", async () => {
    const calls = captureFetch();
    const ctx = createServiceContext(OC as unknown as CloudflareBindings, execCtx);
    expect(ctx.user).toBeUndefined();
    expect(ctx.oomol).toBeDefined();
    await ctx.oomol!.execute("github.get_user" as any, {} as any).catch(() => undefined);
    expect(calls.length).toBeGreaterThan(0);
    expect(calls[0].url.startsWith(OC.OPEN_CONNECTOR_URL)).toBe(true);
    expect(sent(calls[0])).toContain(OC.OPEN_CONNECTOR_TOKEN);
    expect(sent(calls[0])).toContain(OC.OPEN_CONNECTOR_CONNECTION);
  });

  it("is undefined when the project has no connected accounts", () => {
    const { OPEN_CONNECTOR_TOKEN: _t, ...noToken } = OC;
    expect(createServiceContext(noToken as unknown as CloudflareBindings, execCtx).oomol).toBeUndefined();
  });

  it("is the same for every caller of a tool on /mcp", async () => {
    const calls = captureFetch();
    const seen: Array<{ caller: string; hasOomol: boolean }> = [];
    const tool = defineService({
      inputSchema: z.object({}),
      outputSchema: z.object({}).passthrough(),
      exposure: { mcp: { name: "who_am_i_on_github", description: "Uses the owner's GitHub" } },
      handler: async (ctx: ServiceContext) => {
        seen.push({ caller: ctx.user!.id, hasOomol: !!ctx.oomol });
        await ctx.oomol?.execute("github.get_user" as any, {} as any).catch(() => undefined);
        return { ok: true };
      },
    });
    const { app } = new AppBuilder().build({
      modules: [defineModule({ name: "tools", env: [], dependencies: [], services: [tool] })],
      features: { mcp: true },
    });
    const env = { ...OC, BUILDUO_GATEWAY_SECRET: SECRET } as unknown as CloudflareBindings;

    for (const id of ["ps_aliceaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", "ps_bobbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"]) {
      const headers = await signGatewayHeaders(
        { id, email: `${id}@example.test`, name: id, scopes: ["mcp:tools"], clientId: "c", tenant: "t" },
        { secret: SECRET, method: "POST", path: "/mcp" },
      );
      const res = await app.fetch(
        new Request("https://invoices-k3f9.builduo.app/mcp", {
          method: "POST",
          headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", ...headers },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "who_am_i_on_github", arguments: {} } }),
        }),
        env,
        execCtx,
      );
      expect(res.status).toBe(200);
    }

    expect(seen.map((s) => s.hasOomol)).toEqual([true, true]);
    expect(calls).toHaveLength(2);
    for (const call of calls) {
      expect(sent(call)).toContain(OC.OPEN_CONNECTOR_CONNECTION);
      expect(sent(call)).not.toContain("ps_alice");
      expect(sent(call)).not.toContain("ps_bob");
    }
  });
});
