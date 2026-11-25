import { afterEach, describe, expect, it, vi } from "vitest";
import { createServiceContext } from "./context.js";
import { ConnectionError, createConnections, type ConnectionsBackend } from "./connections.js";
import { clearLinkCache, userConnectionName } from "./integrations.js";
import { PLATFORM_ENV_KEY } from "./platform.js";

/**
 * D36: ctx.connections calls a service's own API through whatever credential broker the app has.
 * On Builduo that's OpenConnector's passthrough proxy, with the same account routing as ctx.oomol.
 */
const OC = {
  BUILDUO_CONNECTED: "true",
  OPEN_CONNECTOR_URL: "https://oc.example",
  OPEN_CONNECTOR_TOKEN: "rt_project_token",
  OPEN_CONNECTOR_CONNECTION: "p11112222333344445555666677778888",
};
const ACCOUNTS = JSON.stringify({ linkUrl: "https://builduo.example/apps/p1/me", services: { github: "user" } });
const ALICE = "ps_aliceaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const execCtx = { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext;

interface Sent {
  url: string;
  alias: string | null;
  body: any;
}

/** A fake OpenConnector runtime. `reply` answers proxy calls; `linked` lists aliases per service. */
function fakeRuntime(
  reply: (sent: Sent) => Response = () =>
    Response.json({ success: true, data: { status: 200, headers: { "content-type": "application/json" }, data: [{ id: 1 }] } }),
  linked: Record<string, string[]> = {},
) {
  const calls: Sent[] = [];
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const alias = new Headers(init?.headers).get("x-oo-connector-alias");
    const svc = url.match(/\/v1\/apps\/services\/([^/?]+)/);
    if (svc) {
      const aliases = (linked[svc[1]] ?? []).filter((a) => a === alias);
      return Response.json({ success: true, data: aliases.map((a) => ({ service: svc[1], alias: a })) });
    }
    const sent = { url, alias, body: init?.body ? JSON.parse(String(init.body)) : null };
    calls.push(sent);
    return reply(sent);
  });
  return calls;
}

function ctxFor(env: Record<string, unknown>, user?: { id: string }) {
  return createServiceContext(env as unknown as CloudflareBindings, execCtx, { user });
}

afterEach(() => {
  vi.unstubAllGlobals();
  clearLinkCache();
});

describe("ctx.connections on Builduo (OpenConnector)", () => {
  it("sends the provider's own path through the passthrough proxy and returns its answer", async () => {
    const calls = fakeRuntime();
    const res = await ctxFor(OC).connections!.service("github").get("/user/repos", { per_page: 50, page: undefined });
    expect(res).toEqual({ status: 200, ok: true, headers: { "content-type": "application/json" }, data: [{ id: 1 }] });
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe("https://oc.example/v1/proxy/github");
    expect(calls[0].alias).toBe(OC.OPEN_CONNECTOR_CONNECTION);
    expect(calls[0].body).toEqual({ endpoint: "/user/repos", method: "GET", query: { per_page: 50 } });
  });

  it("returns a provider error status instead of throwing", async () => {
    fakeRuntime(() => Response.json({ success: true, data: { status: 404, headers: {}, data: { message: "Not Found" } } }));
    const res = await ctxFor(OC).connections!.request("github", { method: "POST", path: "/repos/x/y/issues", body: { title: "t" } });
    expect(res.status).toBe(404);
    expect(res.ok).toBe(false);
  });

  it("routes to the caller's own account the same way ctx.oomol does", async () => {
    const own = await userConnectionName(OC.OPEN_CONNECTOR_CONNECTION, ALICE);
    const calls = fakeRuntime(undefined, { github: [own] });
    await ctxFor({ ...OC, OPEN_CONNECTOR_ACCOUNTS: ACCOUNTS }, { id: ALICE }).connections!.service("github").get("/user");
    expect(calls[0].alias).toBe(own);
  });

  it("throws account_not_linked with the link URL when the caller has none", async () => {
    fakeRuntime();
    const err = await ctxFor({ ...OC, OPEN_CONNECTOR_ACCOUNTS: ACCOUNTS }, { id: ALICE })
      .connections!.service("github")
      .get("/user")
      .catch((e) => e);
    expect(err).toBeInstanceOf(ConnectionError);
    expect(err.code).toBe("account_not_linked");
    expect(err.service).toBe("github");
    expect(err.linkUrl).toBe("https://builduo.example/apps/p1/me");
  });

  it("maps broker failures to neutral codes", async () => {
    const answers: Record<string, ConnectionError["code"]> = {
      credential_expired: "reconnect_needed",
      connection_not_found: "not_connected",
      rate_limited: "rate_limited",
      proxy_not_supported: "invalid_request",
      proxy_upstream_timeout: "unavailable",
    };
    for (const [ocCode, expected] of Object.entries(answers)) {
      fakeRuntime(() => Response.json({ success: false, errorCode: ocCode, message: ocCode }, { status: 400 }));
      const err = await ctxFor(OC).connections!.service("notion").post("/v1/search", {}).catch((e) => e);
      expect(err, ocCode).toBeInstanceOf(ConnectionError);
      expect(err.code, ocCode).toBe(expected);
    }
  });

  it("refuses full URLs, odd paths and bad service names before calling anything", async () => {
    const calls = fakeRuntime();
    const connections = ctxFor(OC).connections!;
    for (const path of ["https://evil.example/x", "//evil.example/x", "user", ""]) {
      const err = await connections.service("github").get(path).catch((e) => e);
      expect(err.code, path).toBe("invalid_request");
    }
    expect((await connections.request("../admin", { path: "/x" }).catch((e) => e)).code).toBe("invalid_request");
    expect((await connections.request("github", { path: "/x", method: "TRACE" as any }).catch((e) => e)).code).toBe(
      "invalid_request",
    );
    expect(calls).toHaveLength(0);
  });

  it("is undefined when the project has no connected accounts, or the app isn't connected to Builduo", () => {
    const { OPEN_CONNECTOR_TOKEN: _t, ...noToken } = OC;
    expect(ctxFor(noToken).connections).toBeUndefined();
    expect(ctxFor({ ...OC, BUILDUO_CONNECTED: undefined }).connections).toBeUndefined();
  });
});

describe("ctx.connections self-hosted", () => {
  it("uses the platform's backend when the app isn't connected to Builduo", async () => {
    const seen: unknown[] = [];
    const backend: ConnectionsBackend = {
      async request(service, req) {
        seen.push({ service, ...req });
        return { status: 201, ok: true, headers: {}, data: { created: true } };
      },
    };
    const ctx = ctxFor({ [PLATFORM_ENV_KEY]: { connections: backend } });
    const res = await ctx.connections!.service("crm").post("/contacts", { name: "Ada" });
    expect(res.data).toEqual({ created: true });
    expect(seen).toEqual([{ service: "crm", method: "POST", path: "/contacts", body: { name: "Ada" } }]);
  });

  it("checks arguments the same way whatever the backend", async () => {
    const backend: ConnectionsBackend = { request: vi.fn() };
    const err = await createConnections(backend).request("crm", { path: "http://x" }).catch((e) => e);
    expect(err.code).toBe("invalid_request");
    expect(backend.request).not.toHaveBeenCalled();
  });
});
