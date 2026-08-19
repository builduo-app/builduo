import { describe, it, expect } from "vitest";
import { z } from "zod";
import { Hono } from "hono";
import { McpServerAdapter } from "./mcp-server.js";
import { ModuleRegistry } from "./registry.js";
import type { ModuleConfig, ServiceContext, ServiceDefinition } from "./types.js";

/** Minimal stub ServiceContext for testing */
function stubContext(): ServiceContext {
  return {
    db: {},
    r2: {} as any,
    ai: {} as any,
    env: {} as any,
    waitUntil: () => {},
    enqueue: async () => {},
  };
}

/** Helper to create a service with MCP exposure */
function makeMcpService(
  overrides: Partial<{
    name: string;
    description: string;
    inputSchema: z.ZodType;
    handler: ServiceDefinition["handler"];
  }> = {},
): ServiceDefinition {
  return {
    inputSchema: overrides.inputSchema ?? z.object({ title: z.string() }),
    outputSchema: z.object({ id: z.string() }),
    exposure: {
      mcp: {
        name: overrides.name ?? "test_tool",
        description: overrides.description ?? "A test tool",
      },
    },
    handler: overrides.handler ?? (async (_ctx, _input) => ({ id: "123" })),
  };
}

function makeModule(services: ServiceDefinition[]): ModuleConfig {
  return {
    name: "test-module",
    env: [],
    dependencies: [],
    services,
  };
}

describe("McpServerAdapter", () => {
  describe("registerTools", () => {
    it("registers tools for all MCP-exposed services", () => {
      const registry = new ModuleRegistry();
      const svc1 = makeMcpService({ name: "tool_a", description: "Tool A" });
      const svc2 = makeMcpService({ name: "tool_b", description: "Tool B" });
      registry.register(makeModule([svc1, svc2]));

      const adapter = new McpServerAdapter(registry, () => stubContext());
      // Should not throw
      adapter.registerTools();
    });

    it("does not register tools when no MCP services exist", () => {
      const registry = new ModuleRegistry();
      const apiOnly: ServiceDefinition = {
        inputSchema: z.object({ q: z.string() }),
        outputSchema: z.object({ results: z.array(z.string()) }),
        exposure: { api: { path: "/search", method: "GET" } },
        handler: async () => ({ results: [] }),
      };
      registry.register(makeModule([apiOnly]));

      const adapter = new McpServerAdapter(registry, () => stubContext());
      // Should not throw
      adapter.registerTools();
    });
  });

  describe("handleRequest", () => {
    it("responds to tools/list request (2026-07-28 stateless protocol)", async () => {
      const registry = new ModuleRegistry();
      registry.register(makeModule([makeMcpService()]));

      const adapter = new McpServerAdapter(registry, () => stubContext());
      adapter.registerTools();

      // Wire the adapter into a real Hono app
      const app = new Hono();
      app.all("/mcp", (c) => adapter.handleRequest(c));

      const response = await app.request("/mcp", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/list",
        }),
      });

      expect(response.status).toBe(200);

      // The MCP transport returns SSE for POST requests
      const text = await response.text();
      // Extract JSON from SSE "data:" lines
      const dataLines = text
        .split("\n")
        .filter((line) => line.startsWith("data: "))
        .map((line) => line.slice(6));

      const body = JSON.parse(dataLines[0]);
      expect(body).toHaveProperty("result");
      expect(body.result).toHaveProperty("tools");
      expect(body.result.tools).toHaveLength(1);
      expect(body.result.tools[0].name).toBe("test_tool");
    });

    it("responds to legacy initialize request (2025-era backward compat)", async () => {
      const registry = new ModuleRegistry();
      registry.register(makeModule([makeMcpService()]));

      const adapter = new McpServerAdapter(registry, () => stubContext());
      adapter.registerTools();

      const app = new Hono();
      app.all("/mcp", (c) => adapter.handleRequest(c));

      const response = await app.request("/mcp", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: "2025-03-26",
            capabilities: {},
            clientInfo: { name: "test-client", version: "1.0.0" },
          },
        }),
      });

      expect(response.status).toBe(200);

      const text = await response.text();
      const dataLines = text
        .split("\n")
        .filter((line) => line.startsWith("data: "))
        .map((line) => line.slice(6));

      const body = JSON.parse(dataLines[0]);
      expect(body).toHaveProperty("result");
      expect(body.result).toHaveProperty("serverInfo");
      expect(body.result.serverInfo.name).toBe("buildee-mcp");
    });

    it("returns 415 for non-JSON content type", async () => {
      const registry = new ModuleRegistry();
      registry.register(makeModule([makeMcpService()]));

      const adapter = new McpServerAdapter(registry, () => stubContext());
      adapter.registerTools();

      const app = new Hono();
      app.all("/mcp", (c) => adapter.handleRequest(c));

      const response = await app.request("/mcp", {
        method: "POST",
        headers: {
          "Content-Type": "text/plain",
          Accept: "application/json, text/event-stream",
        },
        body: "not json",
      });

      // The transport should reject with 415 Unsupported Media Type
      expect(response.status).toBe(415);
    });
  });
});
