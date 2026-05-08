import { describe, it, expect, vi, beforeEach } from "vitest";
import { TransportLayer } from "./transport.js";
import type { ServiceContext, ServiceDefinition } from "./types.js";
import { ServiceError } from "./types.js";
import { z } from "zod";

// ── Helpers ─────────────────────────────────────────────────────────

function stubContext(): ServiceContext {
  return {
    db: {},
    r2: {} as R2Bucket,
    ai: {} as Ai,
    env: {} as CloudflareBindings,
    waitUntil: () => {},
    enqueue: async () => {},
  };
}

function makeService(
  overrides: Partial<ServiceDefinition> & {
    exposure: ServiceDefinition["exposure"];
  },
): ServiceDefinition {
  return {
    inputSchema: z.object({}),
    outputSchema: z.object({}),
    handler: overrides.handler ?? (async () => ({})),
    exposure: overrides.exposure,
  };
}

function stubExecCtx(): ExecutionContext {
  return {
    waitUntil: () => {},
    passThroughOnException: () => {},
  } as unknown as ExecutionContext;
}

// ── Tests ───────────────────────────────────────────────────────────

describe("TransportLayer", () => {
  let createContext: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    createContext = vi.fn(() => stubContext());
  });

  describe("HTTP transport (default)", () => {
    it("defaults to HTTP when no transport is specified", async () => {
      const handler = vi.fn(async () => ({ ok: true }));
      const service = makeService({
        exposure: { api: { path: "/test", method: "GET" } },
        handler,
      });

      const layer = new TransportLayer(createContext);
      const request = new Request("http://localhost/test");
      const response = await layer.route(
        request,
        {} as CloudflareBindings,
        service,
        stubExecCtx(),
        {},
      );

      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ ok: true });
      expect(handler).toHaveBeenCalledOnce();
    });

    it("routes via HTTP when transport is explicitly 'http'", async () => {
      const handler = vi.fn(async () => ({ result: 42 }));
      const service = makeService({
        exposure: { api: { path: "/calc", method: "POST", transport: "http" } },
        handler,
      });

      const layer = new TransportLayer(createContext);
      const response = await layer.route(
        new Request("http://localhost/calc"),
        {} as CloudflareBindings,
        service,
        stubExecCtx(),
        { x: 1 },
      );

      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ result: 42 });
      expect(handler).toHaveBeenCalledWith(expect.anything(), { x: 1 });
    });

    it("passes validated input to the service handler", async () => {
      const handler = vi.fn(async (_ctx: ServiceContext, input: unknown) => input);
      const service = makeService({
        exposure: { api: { path: "/echo", method: "POST" } },
        handler,
      });

      const layer = new TransportLayer(createContext);
      const input = { name: "test", value: 123 };
      const response = await layer.route(
        new Request("http://localhost/echo"),
        {} as CloudflareBindings,
        service,
        stubExecCtx(),
        input,
      );

      expect(response.status).toBe(200);
      expect(await response.json()).toEqual(input);
    });

    it("returns structured error for ServiceError", async () => {
      const handler = vi.fn(async () => {
        throw new ServiceError("NOT_FOUND", "Item not found", 404);
      });
      const service = makeService({
        exposure: { api: { path: "/item", method: "GET" } },
        handler,
      });

      const layer = new TransportLayer(createContext);
      const response = await layer.route(
        new Request("http://localhost/item"),
        {} as CloudflareBindings,
        service,
        stubExecCtx(),
        {},
      );

      expect(response.status).toBe(404);
      const body = await response.json();
      expect(body).toEqual({
        error: "NOT_FOUND",
        message: "Item not found",
      });
    });

    it("returns 500 for unexpected errors", async () => {
      const handler = vi.fn(async () => {
        throw new Error("unexpected boom");
      });
      const service = makeService({
        exposure: { api: { path: "/boom", method: "GET" } },
        handler,
      });

      const layer = new TransportLayer(createContext);
      const response = await layer.route(
        new Request("http://localhost/boom"),
        {} as CloudflareBindings,
        service,
        stubExecCtx(),
        {},
      );

      expect(response.status).toBe(500);
      const body = await response.json();
      expect(body).toEqual({
        error: "INTERNAL_ERROR",
        message: "An unexpected error occurred",
      });
    });

    it("includes ServiceError details when present", async () => {
      const handler = vi.fn(async () => {
        throw new ServiceError("CONFLICT", "Duplicate entry", 409, {
          field: "email",
        });
      });
      const service = makeService({
        exposure: { api: { path: "/dup", method: "POST" } },
        handler,
      });

      const layer = new TransportLayer(createContext);
      const response = await layer.route(
        new Request("http://localhost/dup"),
        {} as CloudflareBindings,
        service,
        stubExecCtx(),
        {},
      );

      expect(response.status).toBe(409);
      const body = await response.json();
      expect(body).toEqual({
        error: "CONFLICT",
        message: "Duplicate entry",
        details: { field: "email" },
      });
    });
  });

  describe("WebSocket transport", () => {
    it("proxies request to Durable Object when transport is 'websocket'", async () => {
      // Note: can't construct a real 101 response in standard API; use 200 as proxy stand-in
      const mockResponse = new Response("ws-ok", { status: 200 });
      const mockStub = { fetch: vi.fn(async () => mockResponse) };
      const mockNamespace = {
        idFromName: vi.fn(() => "mock-id"),
        get: vi.fn(() => mockStub),
      };

      // Services without a websocket handler fall back to ORCHESTRATOR
      const env = { ORCHESTRATOR: mockNamespace } as unknown as CloudflareBindings;
      const service = makeService({
        exposure: {
          api: { path: "/ws", method: "GET", transport: "websocket" },
        },
      });

      const layer = new TransportLayer(createContext);
      const request = new Request("http://localhost/ws");
      const response = await layer.route(
        request,
        env,
        service,
        stubExecCtx(),
      );

      expect(response).toBe(mockResponse);
      expect(mockNamespace.idFromName).toHaveBeenCalledWith("/ws");
      expect(mockNamespace.get).toHaveBeenCalledWith("mock-id");
      expect(mockStub.fetch).toHaveBeenCalledWith(request);
    });

    it("uses configurable Durable Object binding name", async () => {
      const mockResponse = new Response("ws-ok", { status: 200 });
      const mockStub = { fetch: vi.fn(async () => mockResponse) };
      const mockNamespace = {
        idFromName: vi.fn(() => "mock-id"),
        get: vi.fn(() => mockStub),
      };

      const env = { MY_DO: mockNamespace } as unknown as CloudflareBindings;
      const service = makeService({
        exposure: {
          api: { path: "/chat", method: "GET", transport: "websocket" },
        },
      });

      const layer = new TransportLayer(createContext, {
        orchestratorBinding: "MY_DO",
      });
      const response = await layer.route(
        new Request("http://localhost/chat"),
        env,
        service,
        stubExecCtx(),
      );

      expect(response).toBe(mockResponse);
    });

    it("returns 500 when Durable Object binding is missing", async () => {
      const env = {} as CloudflareBindings;
      const service = makeService({
        exposure: {
          api: { path: "/ws", method: "GET", transport: "websocket" },
        },
      });

      const layer = new TransportLayer(createContext);
      const response = await layer.route(
        new Request("http://localhost/ws"),
        env,
        service,
        stubExecCtx(),
      );

      expect(response.status).toBe(500);
      const body = await response.json();
      expect(body.error).toBe("CONFIGURATION_ERROR");
      expect(body.message).toContain("ORCHESTRATOR");
    });

    it("does not invoke the service handler for WebSocket transport", async () => {
      const handler = vi.fn(async () => ({}));
      const mockStub = { fetch: vi.fn(async () => new Response("ws")) };
      const mockNamespace = {
        idFromName: vi.fn(() => "id"),
        get: vi.fn(() => mockStub),
      };

      const env = { ORCHESTRATOR: mockNamespace } as unknown as CloudflareBindings;
      const service = makeService({
        exposure: {
          api: { path: "/ws", method: "GET", transport: "websocket" },
        },
        handler,
      });

      const layer = new TransportLayer(createContext);
      await layer.route(
        new Request("http://localhost/ws"),
        env,
        service,
        stubExecCtx(),
      );

      expect(handler).not.toHaveBeenCalled();
      expect(createContext).not.toHaveBeenCalled();
    });

    it("forwards the original request to the Durable Object", async () => {
      const mockStub = { fetch: vi.fn(async () => new Response("ok")) };
      const mockNamespace = {
        idFromName: vi.fn(() => "id"),
        get: vi.fn(() => mockStub),
      };

      const env = { ORCHESTRATOR: mockNamespace } as unknown as CloudflareBindings;
      const service = makeService({
        exposure: {
          api: { path: "/ws", method: "GET", transport: "websocket" },
        },
      });

      const layer = new TransportLayer(createContext);
      const request = new Request("http://localhost/ws", {
        headers: { Upgrade: "websocket" },
      });
      await layer.route(request, env, service, stubExecCtx());

      // The exact same request object is forwarded
      expect(mockStub.fetch).toHaveBeenCalledWith(request);
    });

    it("routes to WS_SERVICES when service has a websocket handler", async () => {
      const mockResponse = new Response("ws-ok", { status: 200 });
      const mockStub = { fetch: vi.fn(async () => mockResponse) };
      const mockNamespace = {
        idFromName: vi.fn(() => "mock-id"),
        get: vi.fn(() => mockStub),
      };

      const env = { WS_SERVICES: mockNamespace } as unknown as CloudflareBindings;
      const service = {
        ...makeService({
          exposure: {
            api: { path: "/api/live", method: "GET", transport: "websocket" as const },
          },
        }),
        websocket: {
          onMessage: async () => {},
        },
      };

      const layer = new TransportLayer(createContext);
      const request = new Request("http://localhost/api/live");
      const response = await layer.route(request, env, service, stubExecCtx());

      expect(response).toBe(mockResponse);
      expect(mockNamespace.idFromName).toHaveBeenCalledWith("/api/live");
    });

    it("falls back to ORCHESTRATOR when service has no websocket handler", async () => {
      const mockResponse = new Response("ws-ok", { status: 200 });
      const mockStub = { fetch: vi.fn(async () => mockResponse) };
      const orchestratorNs = {
        idFromName: vi.fn(() => "mock-id"),
        get: vi.fn(() => mockStub),
      };
      const wsServicesNs = {
        idFromName: vi.fn(() => "mock-id"),
        get: vi.fn(() => mockStub),
      };

      const env = {
        ORCHESTRATOR: orchestratorNs,
        WS_SERVICES: wsServicesNs,
      } as unknown as CloudflareBindings;

      const service = makeService({
        exposure: {
          api: { path: "/ws", method: "GET", transport: "websocket" },
        },
      });

      const layer = new TransportLayer(createContext);
      await layer.route(new Request("http://localhost/ws"), env, service, stubExecCtx());

      expect(orchestratorNs.idFromName).toHaveBeenCalled();
      expect(wsServicesNs.idFromName).not.toHaveBeenCalled();
    });
  });
});
