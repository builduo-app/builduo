import { afterEach, describe, it, expect, vi } from "vitest";
import { z } from "zod";
import { AppBuilder } from "./app-builder.js";
import { createServiceContext } from "./context.js";
import { defineModule, defineService } from "./index.js";
import { signGatewayHeaders } from "./gateway-auth.js";
import type { ServiceContext } from "./types.js";
import {
  ACCOUNT_NOT_LINKED,
  clearLinkCache,
  LINK_CACHE_MS,
  parseAccountsConfig,
  userConnectionName,
} from "./integrations.js";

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

/**
 * 6.5: services the editors set to "each user's own account" act as the caller's linked
 * account; the connection name comes from the caller the gateway vouched for.
 */
describe("ctx.oomol with per-user accounts", () => {
  const ACCOUNTS = JSON.stringify({
    linkUrl: "https://builduo.example/apps/p1/me",
    services: { github: "user", notion: "prefer_user" },
  });
  const ENV = { ...OC, OPEN_CONNECTOR_ACCOUNTS: ACCOUNTS };
  const ALICE = "ps_aliceaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

  /** A fake runtime: `linked` are the aliases that have a connection (per service). */
  function fakeRuntime(linked: Record<string, string[]>) {
    const calls: { url: string; alias: string | null }[] = [];
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const alias = new Headers(init?.headers).get("x-oo-connector-alias");
      calls.push({ url, alias });
      const svc = url.match(/\/v1\/apps\/services\/([^/?]+)/);
      if (svc) {
        const aliases = (linked[svc[1]] ?? []).filter((a) => a === alias);
        return Response.json({ success: true, data: aliases.map((a) => ({ service: svc[1], alias: a })) });
      }
      return Response.json({ success: true, data: { ok: true, alias } });
    });
    return calls;
  }

  function ctxFor(user?: { id: string }, env: Record<string, string> = ENV) {
    return createServiceContext(env as unknown as CloudflareBindings, execCtx, { user });
  }

  afterEach(() => clearLinkCache());

  it("derives the same connection name Builduo does", async () => {
    const name = await userConnectionName(OC.OPEN_CONNECTOR_CONNECTION, ALICE);
    expect(name).toMatch(new RegExp(`^${OC.OPEN_CONNECTOR_CONNECTION}u[0-9a-f]{24}$`));
    expect(name.length).toBeLessThanOrEqual(64);
    expect(await userConnectionName(OC.OPEN_CONNECTOR_CONNECTION, "ps_other")).not.toBe(name);
  });

  it("acts as the caller's own account when they linked one", async () => {
    const own = await userConnectionName(OC.OPEN_CONNECTOR_CONNECTION, ALICE);
    const calls = fakeRuntime({ github: [own] });
    const out = await ctxFor({ id: ALICE }).oomol!.execute("github.get_user" as any, {} as any);
    expect(out).toMatchObject({ alias: own });
    // The sugar and proxy route the same way
    await (ctxFor({ id: ALICE }).oomol as any).github.list_repos({});
    await ctxFor({ id: ALICE }).oomol!.proxy("github" as any, { endpoint: "/user", method: "GET" });
    const executed = calls.filter((c) => !c.url.includes("/v1/apps/"));
    expect(executed.map((c) => c.alias)).toEqual([own, own, own]);
  });

  it("refuses with account_not_linked and the link URL when the caller has none", async () => {
    fakeRuntime({});
    const err = await ctxFor({ id: ALICE }).oomol!.execute("github.get_user" as any, {} as any).catch((e) => e);
    expect(err.code).toBe(ACCOUNT_NOT_LINKED);
    expect(err.status).toBe(403);
    expect(err.message).toContain("https://builduo.example/apps/p1/me");
  });

  it("refuses a run with no caller for a 'user' service; 'prefer_user' falls back to the project", async () => {
    const calls = fakeRuntime({});
    const err = await ctxFor(undefined).oomol!.execute("github.get_user" as any, {} as any).catch((e) => e);
    expect(err.code).toBe(ACCOUNT_NOT_LINKED);
    expect(await ctxFor(undefined).oomol!.execute("notion.search" as any, {} as any)).toMatchObject({
      alias: OC.OPEN_CONNECTOR_CONNECTION,
    });
    expect(await ctxFor({ id: ALICE }).oomol!.execute("notion.search" as any, {} as any)).toMatchObject({
      alias: OC.OPEN_CONNECTOR_CONNECTION,
    });
    expect(calls.some((c) => c.url.includes("/v1/apps/services/notion"))).toBe(true);
  });

  it("leaves other services, and an app without the setting, on the project's account", async () => {
    const calls = fakeRuntime({});
    expect(await ctxFor({ id: ALICE }).oomol!.execute("slack.post" as any, {} as any)).toMatchObject({
      alias: OC.OPEN_CONNECTOR_CONNECTION,
    });
    expect(await ctxFor({ id: ALICE }, OC).oomol!.execute("github.get_user" as any, {} as any)).toMatchObject({
      alias: OC.OPEN_CONNECTOR_CONNECTION,
    });
    expect(calls.every((c) => !c.url.includes("/v1/apps/"))).toBe(true);
  });

  it("notices an unlink once the short cache expires", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const own = await userConnectionName(OC.OPEN_CONNECTOR_CONNECTION, ALICE);
      const linked: Record<string, string[]> = { github: [own] };
      fakeRuntime(linked);
      await ctxFor({ id: ALICE }).oomol!.execute("github.get_user" as any, {} as any);
      linked.github = [];
      vi.advanceTimersByTime(LINK_CACHE_MS + 1);
      const err = await ctxFor({ id: ALICE }).oomol!.execute("github.get_user" as any, {} as any).catch((e) => e);
      expect(err.code).toBe(ACCOUNT_NOT_LINKED);
    } finally {
      vi.useRealTimers();
    }
  });

  it("before anyone linked (no token yet), says so without calling OpenConnector", async () => {
    const calls = fakeRuntime({});
    const { OPEN_CONNECTOR_TOKEN: _t, ...noToken } = ENV;
    const ctx = ctxFor({ id: ALICE }, noToken);
    const err = await ctx.oomol!.execute("github.get_user" as any, {} as any).catch((e) => e);
    expect(err.code).toBe(ACCOUNT_NOT_LINKED);
    const other = await ctx.oomol!.execute("slack.post" as any, {} as any).catch((e) => e);
    expect(other.code).toBe("no_connection");
    expect(calls).toHaveLength(0);
  });

  it("fails loudly when the link check itself fails, instead of guessing", async () => {
    for (const status of [500, 401]) {
      clearLinkCache();
      vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (url.includes("/v1/apps/services/")) return new Response("down", { status });
        return Response.json({ success: true, data: { ok: true } });
      });
      // prefer_user must not silently fall back to the project's account on an outage either
      for (const action of ["github.get_user", "notion.search"]) {
        const err = await ctxFor({ id: ALICE }).oomol!.execute(action as any, {} as any).catch((e) => e);
        expect(err).toBeInstanceOf(Error);
        expect(String(err.message)).toMatch(/Network request failed|checking linked accounts/);
      }
    }
    // 403/404 mean "not linked": refused with the link, not an outage
    clearLinkCache();
    vi.stubGlobal("fetch", async () => new Response("no", { status: 404 }));
    const err = await ctxFor({ id: ALICE }).oomol!.execute("github.get_user" as any, {} as any).catch((e) => e);
    expect(err.code).toBe(ACCOUNT_NOT_LINKED);
  });

  it("ignores a malformed OPEN_CONNECTOR_ACCOUNTS (project accounts only)", () => {
    expect(parseAccountsConfig("{nope")).toBeNull();
    expect(parseAccountsConfig(JSON.stringify({ linkUrl: "x", services: { a: "user", b: "root" } }))?.services).toEqual(
      Object.assign(Object.create(null), { a: "user" }),
    );
  });

  it("tells an MCP caller to link their account", async () => {
    fakeRuntime({});
    const tool = defineService({
      inputSchema: z.object({}),
      outputSchema: z.object({}).passthrough(),
      exposure: { mcp: { name: "my_repos", description: "Lists my GitHub repos" } },
      handler: async (ctx: ServiceContext) => ctx.oomol!.execute("github.list_repos" as any, {} as any),
    });
    const { app } = new AppBuilder().build({
      modules: [defineModule({ name: "tools", env: [], dependencies: [], services: [tool] })],
      features: { mcp: true },
    });
    const headers = await signGatewayHeaders(
      { id: ALICE, email: "a@example.test", name: "A", scopes: ["mcp:tools"], clientId: "c", tenant: "t" },
      { secret: SECRET, method: "POST", path: "/mcp" },
    );
    const res = await app.fetch(
      new Request("https://invoices-k3f9.builduo.app/mcp", {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", ...headers },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "my_repos", arguments: {} } }),
      }),
      { ...ENV, BUILDUO_GATEWAY_SECRET: SECRET } as unknown as CloudflareBindings,
      execCtx,
    );
    const text = await res.text();
    expect(text).toContain("ACCOUNT_NOT_LINKED");
    expect(text).toContain("apps/p1/me");
  });
});
