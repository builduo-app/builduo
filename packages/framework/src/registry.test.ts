import { describe, it, expect } from "vitest";
import { z } from "zod";
import { ModuleRegistry } from "./registry.js";
import type { ModuleConfig, ServiceDefinition } from "./types.js";

/** Helper to create a minimal service definition */
function makeService(
  exposure: ServiceDefinition["exposure"],
): ServiceDefinition {
  return {
    inputSchema: z.object({ value: z.string() }),
    outputSchema: z.object({ ok: z.boolean() }),
    exposure,
    handler: async () => ({ ok: true }),
  };
}

/** Helper to create a minimal module config */
function makeModule(overrides: Partial<ModuleConfig> = {}): ModuleConfig {
  return {
    name: "test-module",
    env: [],
    dependencies: [],
    services: [],
    ...overrides,
  };
}

describe("ModuleRegistry", () => {
  describe("register", () => {
    it("stores a module by name", () => {
      const registry = new ModuleRegistry();
      const mod = makeModule({ name: "auth" });
      registry.register(mod);

      expect(registry.getModules().get("auth")).toBe(mod);
    });

    it("indexes services by qualified ID using mcp.name", () => {
      const registry = new ModuleRegistry();
      const svc = makeService({ mcp: { name: "create_task", description: "d" } });
      registry.register(makeModule({ name: "tasks", services: [svc] }));

      expect(registry.getServices().get("tasks.create_task")).toBe(svc);
    });

    it("indexes services by qualified ID using http.name", () => {
      const registry = new ModuleRegistry();
      const svc = makeService({ http: { name: "get_api_items", path: "/api/items", method: "GET", description: "d" } });
      registry.register(makeModule({ name: "items", services: [svc] }));

      expect(registry.getServices().get("items.get_api_items")).toBe(svc);
    });

    it("indexes services by qualified ID using queue.name", () => {
      const registry = new ModuleRegistry();
      const svc = makeService({ queue: { name: "email-queue" } });
      registry.register(makeModule({ name: "notif", services: [svc] }));

      expect(registry.getServices().get("notif.email-queue")).toBe(svc);
    });
  });

  describe("filter methods", () => {
    it("getHttpServices returns only services with an http route", () => {
      const registry = new ModuleRegistry();
      const apiSvc = makeService({ http: { name: "get_a", path: "/a", method: "GET", description: "d" } });
      const mcpSvc = makeService({ mcp: { name: "t", description: "d" } });
      registry.register(makeModule({ services: [apiSvc, mcpSvc] }));

      expect(registry.getHttpServices()).toEqual([apiSvc]);
    });

    it("getMcpServices returns only services with mcp exposure", () => {
      const registry = new ModuleRegistry();
      const apiSvc = makeService({ http: { name: "get_a", path: "/a", method: "GET", description: "d" } });
      const mcpSvc = makeService({ mcp: { name: "t", description: "d" } });
      registry.register(makeModule({ services: [apiSvc, mcpSvc] }));

      expect(registry.getMcpServices()).toEqual([mcpSvc]);
    });

    it("getScheduledServices returns only services with schedule exposure", () => {
      const registry = new ModuleRegistry();
      const cronSvc = makeService({ schedule: { cron: "*/5 * * * *" } });
      const apiSvc = makeService({ http: { name: "post_b", path: "/b", method: "POST", description: "d" } });
      registry.register(makeModule({ services: [cronSvc, apiSvc] }));

      expect(registry.getScheduledServices()).toEqual([cronSvc]);
    });

    it("getQueueServices returns only services with queue exposure", () => {
      const registry = new ModuleRegistry();
      const qSvc = makeService({ queue: { name: "q1" } });
      const apiSvc = makeService({ http: { name: "get_c", path: "/c", method: "GET", description: "d" } });
      registry.register(makeModule({ services: [qSvc, apiSvc] }));

      expect(registry.getQueueServices()).toEqual([qSvc]);
    });

    it("returns services with dual exposure in both filters", () => {
      const registry = new ModuleRegistry();
      const dual = makeService({
        http: { name: "post_api_email", path: "/api/email", method: "POST", description: "d" },
        queue: { name: "email-queue" },
      });
      registry.register(makeModule({ services: [dual] }));

      expect(registry.getHttpServices()).toEqual([dual]);
      expect(registry.getQueueServices()).toEqual([dual]);
    });
  });

  describe("validateEnv", () => {
    it("returns success when all required vars are present", () => {
      const registry = new ModuleRegistry();
      registry.register(
        makeModule({
          name: "m1",
          env: [
            { name: "API_KEY", type: "secret", description: "key", required: true },
          ],
        }),
      );

      const result = registry.validateEnv({ API_KEY: "abc" });
      expect(result.success).toBe(true);
      expect(result.errors).toHaveLength(0);
    });

    it("returns errors for missing required vars with variable and module name", () => {
      const registry = new ModuleRegistry();
      registry.register(
        makeModule({
          name: "payments",
          env: [
            { name: "STRIPE_KEY", type: "secret", description: "Stripe", required: true },
          ],
        }),
      );

      const result = registry.validateEnv({});
      expect(result.success).toBe(false);
      expect(result.errors).toHaveLength(1);
      expect(result.errors[0].variable).toBe("STRIPE_KEY");
      expect(result.errors[0].module).toBe("payments");
      expect(result.errors[0].message).toContain("STRIPE_KEY");
      expect(result.errors[0].message).toContain("payments");
    });

    it("ignores optional env vars", () => {
      const registry = new ModuleRegistry();
      registry.register(
        makeModule({
          env: [
            { name: "OPT_VAR", type: "string", description: "optional", required: false },
          ],
        }),
      );

      const result = registry.validateEnv({});
      expect(result.success).toBe(true);
    });

    it("validates across multiple modules", () => {
      const registry = new ModuleRegistry();
      registry.register(
        makeModule({
          name: "mod-a",
          env: [{ name: "A_VAR", type: "string", description: "a", required: true }],
        }),
      );
      registry.register(
        makeModule({
          name: "mod-b",
          env: [{ name: "B_VAR", type: "string", description: "b", required: true }],
        }),
      );

      const result = registry.validateEnv({ A_VAR: "ok" });
      expect(result.success).toBe(false);
      expect(result.errors).toHaveLength(1);
      expect(result.errors[0].variable).toBe("B_VAR");
      expect(result.errors[0].module).toBe("mod-b");
    });
  });

  describe("getAggregatedEnvDeclarations", () => {
    it("aggregates env declarations from all modules", () => {
      const registry = new ModuleRegistry();
      const envA = { name: "A", type: "string" as const, description: "a", required: true };
      const envB = { name: "B", type: "secret" as const, description: "b", required: false };
      registry.register(makeModule({ name: "m1", env: [envA] }));
      registry.register(makeModule({ name: "m2", env: [envB] }));

      const all = registry.getAggregatedEnvDeclarations();
      expect(all).toEqual([envA, envB]);
    });
  });

  describe("getDrizzleSchemas", () => {
    it("returns empty record when no schemas set", () => {
      const registry = new ModuleRegistry();
      expect(registry.getDrizzleSchemas()).toEqual({});
    });

    it("returns schemas set for modules", () => {
      const registry = new ModuleRegistry();
      const schema = { users: { id: "serial" } };
      registry.setDrizzleSchemas("auth", schema);

      expect(registry.getDrizzleSchemas()).toEqual({ auth: schema });
    });
  });
});
