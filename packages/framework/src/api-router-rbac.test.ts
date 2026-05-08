import { describe, it, expect, vi } from "vitest";
import { z } from "zod";
import { ModuleRegistry } from "./registry.js";
import { ApiRouter } from "./api-router.js";
import { RbacMiddleware, StaticPermissionResolver } from "./rbac.js";
import { AuthMiddleware } from "./auth.js";
import type { AuthUser, AuthSession, BetterAuthAPI } from "./auth.js";
import type { ServiceContext, ServiceDefinition, ModuleConfig } from "./types.js";
import type { MiddlewareHandler } from "hono";

// ── Helpers ─────────────────────────────────────────────────────────

const testUser: AuthUser = {
  id: "user-1",
  email: "alice@test.com",
  name: "Alice",
};

const fakeSession: AuthSession = {
  user: testUser,
  session: {
    id: "sess-1",
    userId: "user-1",
    expiresAt: new Date(Date.now() + 3600_000),
  },
};

const mockContext = (): ServiceContext =>
  ({
    db: {},
    r2: {} as R2Bucket,
    ai: {} as Ai,
    env: {} as CloudflareBindings,
    waitUntil: () => {},
    enqueue: async () => {},
  }) as any;

function makeService(overrides: {
  path: string;
  method?: "GET" | "POST";
  auth?: boolean;
  permission?: string;
  handler?: (ctx: ServiceContext, input: any) => Promise<any>;
}): ServiceDefinition {
  const method = overrides.method ?? "POST";
  const isBody = ["POST", "PUT", "PATCH"].includes(method);
  return {
    inputSchema: isBody
      ? z.object({ title: z.string() })
      : z.object({}),
    outputSchema: z.object({ ok: z.boolean() }),
    exposure: {
      api: {
        path: overrides.path,
        method,
        description: "test",
        tags: ["test"],
        auth: overrides.auth,
        permission: overrides.permission,
      },
    },
    handler: overrides.handler ?? (async () => ({ ok: true })),
  };
}

function makeModule(name: string, services: ServiceDefinition[]): ModuleConfig {
  return { name, env: [], dependencies: [], services };
}

function makeMockAuth(sessionResult: AuthSession | null = fakeSession): BetterAuthAPI {
  return {
    getSession: vi.fn().mockResolvedValue(sessionResult),
  };
}

// ── Tests ───────────────────────────────────────────────────────────

describe("ApiRouter RBAC integration", () => {
  describe("routes with permission get RBAC middleware in the chain", () => {
    it("returns 403 when user lacks the required permission", async () => {
      const registry = new ModuleRegistry();
      registry.register(
        makeModule("tasks", [
          makeService({ path: "/api/tasks", method: "POST", permission: "tasks:create" }),
        ]),
      );

      const auth = new AuthMiddleware(makeMockAuth(fakeSession));
      const resolver = new StaticPermissionResolver(
        new Map([["user-1", ["tasks:read"]]]), // has read, not create
      );
      const rbac = new RbacMiddleware(resolver);
      const router = new ApiRouter(registry, auth.middleware(), rbac);
      const app = router.buildRoutes(() => mockContext());

      const res = await app.request("/api/tasks", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ title: "test" }),
      });

      expect(res.status).toBe(403);
      const body = await res.json();
      expect(body).toEqual({ error: "FORBIDDEN", message: "Insufficient permissions" });
    });

    it("returns 200 when user has the required permission", async () => {
      const registry = new ModuleRegistry();
      registry.register(
        makeModule("tasks", [
          makeService({ path: "/api/tasks", method: "POST", permission: "tasks:create" }),
        ]),
      );

      const auth = new AuthMiddleware(makeMockAuth(fakeSession));
      const resolver = new StaticPermissionResolver(
        new Map([["user-1", ["tasks:create"]]]),
      );
      const rbac = new RbacMiddleware(resolver);
      const router = new ApiRouter(registry, auth.middleware(), rbac);
      const app = router.buildRoutes(() => mockContext());

      const res = await app.request("/api/tasks", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ title: "test" }),
      });

      expect(res.status).toBe(200);
    });
  });

  describe("routes without permission skip RBAC (auth-only)", () => {
    it("allows authenticated requests without permission check", async () => {
      const resolverSpy = vi.fn().mockResolvedValue([]);
      const registry = new ModuleRegistry();
      registry.register(
        makeModule("tasks", [
          makeService({ path: "/api/tasks", method: "POST" }), // no permission
        ]),
      );

      const auth = new AuthMiddleware(makeMockAuth(fakeSession));
      const rbac = new RbacMiddleware({ resolvePermissions: resolverSpy });
      const router = new ApiRouter(registry, auth.middleware(), rbac);
      const app = router.buildRoutes(() => mockContext());

      const res = await app.request("/api/tasks", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ title: "test" }),
      });

      expect(res.status).toBe(200);
      // Resolver should never be called since no permission is configured
      expect(resolverSpy).not.toHaveBeenCalled();
    });
  });

  describe("routes with auth: false skip both auth and RBAC", () => {
    it("allows unauthenticated requests and skips RBAC", async () => {
      const resolverSpy = vi.fn().mockResolvedValue([]);
      const authSpy = makeMockAuth(null); // would fail auth
      const registry = new ModuleRegistry();
      registry.register(
        makeModule("public", [
          makeService({ path: "/api/public", method: "POST", auth: false, permission: "tasks:read" }),
        ]),
      );

      const auth = new AuthMiddleware(authSpy);
      const rbac = new RbacMiddleware({ resolvePermissions: resolverSpy });
      const router = new ApiRouter(registry, auth.middleware(), rbac);
      const app = router.buildRoutes(() => mockContext());

      const res = await app.request("/api/public", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ title: "test" }),
      });

      expect(res.status).toBe(200);
      // Neither auth nor RBAC should have been invoked
      expect(authSpy.getSession).not.toHaveBeenCalled();
      expect(resolverSpy).not.toHaveBeenCalled();
    });
  });

  describe("invalid permission strings throw during buildRoutes()", () => {
    it("throws for uppercase permission", () => {
      const registry = new ModuleRegistry();
      registry.register(
        makeModule("tasks", [
          makeService({ path: "/api/tasks", method: "POST", permission: "Tasks:Create" }),
        ]),
      );

      const auth = new AuthMiddleware(makeMockAuth());
      const rbac = new RbacMiddleware(new StaticPermissionResolver(new Map()));
      const router = new ApiRouter(registry, auth.middleware(), rbac);

      expect(() => router.buildRoutes(() => mockContext())).toThrow(
        /Invalid permission "Tasks:Create" on service "\/api\/tasks"/,
      );
    });

    it("throws for permission with multiple colons", () => {
      const registry = new ModuleRegistry();
      registry.register(
        makeModule("tasks", [
          makeService({ path: "/api/tasks", method: "POST", permission: "tasks:sub:create" }),
        ]),
      );

      const auth = new AuthMiddleware(makeMockAuth());
      const rbac = new RbacMiddleware(new StaticPermissionResolver(new Map()));
      const router = new ApiRouter(registry, auth.middleware(), rbac);

      expect(() => router.buildRoutes(() => mockContext())).toThrow(
        /Invalid permission/,
      );
    });

    it("throws for permission with special characters", () => {
      const registry = new ModuleRegistry();
      registry.register(
        makeModule("tasks", [
          makeService({ path: "/api/tasks", method: "POST", permission: "tasks:create!" }),
        ]),
      );

      const auth = new AuthMiddleware(makeMockAuth());
      const rbac = new RbacMiddleware(new StaticPermissionResolver(new Map()));
      const router = new ApiRouter(registry, auth.middleware(), rbac);

      expect(() => router.buildRoutes(() => mockContext())).toThrow(
        /Invalid permission/,
      );
    });
  });

  describe("middleware execution order: Auth → RBAC → Handler", () => {
    it("executes in correct order when all pass", async () => {
      const callOrder: string[] = [];

      // Custom auth middleware that tracks call order
      const trackingAuthMiddleware: MiddlewareHandler = async (c, next) => {
        callOrder.push("auth");
        // Simulate setting user
        c.set("authUser", testUser);
        await next();
      };

      // Custom resolver that tracks call order
      const trackingResolver = {
        resolvePermissions: async (userId: string) => {
          callOrder.push("rbac");
          return ["tasks:create"];
        },
      };

      const registry = new ModuleRegistry();
      registry.register(
        makeModule("tasks", [
          makeService({
            path: "/api/tasks",
            method: "POST",
            permission: "tasks:create",
            handler: async () => {
              callOrder.push("handler");
              return { ok: true };
            },
          }),
        ]),
      );

      const rbac = new RbacMiddleware(trackingResolver);
      const router = new ApiRouter(registry, trackingAuthMiddleware, rbac);
      const app = router.buildRoutes(() => mockContext());

      const res = await app.request("/api/tasks", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ title: "test" }),
      });

      expect(res.status).toBe(200);
      expect(callOrder).toEqual(["auth", "rbac", "handler"]);
    });
  });

  describe("401 from auth prevents RBAC from running", () => {
    it("short-circuits at auth and never calls RBAC resolver", async () => {
      const resolverSpy = vi.fn().mockResolvedValue(["tasks:create"]);

      const registry = new ModuleRegistry();
      registry.register(
        makeModule("tasks", [
          makeService({ path: "/api/tasks", method: "POST", permission: "tasks:create" }),
        ]),
      );

      // Auth returns null session → 401
      const auth = new AuthMiddleware(makeMockAuth(null));
      const rbac = new RbacMiddleware({ resolvePermissions: resolverSpy });
      const router = new ApiRouter(registry, auth.middleware(), rbac);
      const app = router.buildRoutes(() => mockContext());

      const res = await app.request("/api/tasks", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ title: "test" }),
      });

      expect(res.status).toBe(401);
      expect(resolverSpy).not.toHaveBeenCalled();
    });
  });

  describe("403 from RBAC prevents handler from running", () => {
    it("short-circuits at RBAC and never calls handler", async () => {
      const handlerSpy = vi.fn().mockResolvedValue({ ok: true });

      const registry = new ModuleRegistry();
      registry.register(
        makeModule("tasks", [
          makeService({
            path: "/api/tasks",
            method: "POST",
            permission: "tasks:create",
            handler: handlerSpy,
          }),
        ]),
      );

      const auth = new AuthMiddleware(makeMockAuth(fakeSession));
      // User has no permissions → 403
      const resolver = new StaticPermissionResolver(new Map([["user-1", []]]));
      const rbac = new RbacMiddleware(resolver);
      const router = new ApiRouter(registry, auth.middleware(), rbac);
      const app = router.buildRoutes(() => mockContext());

      const res = await app.request("/api/tasks", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ title: "test" }),
      });

      expect(res.status).toBe(403);
      expect(handlerSpy).not.toHaveBeenCalled();
    });
  });

  describe("403 response schema in OpenAPI spec for permissioned routes", () => {
    it("includes 403 response for routes with permission", async () => {
      const registry = new ModuleRegistry();
      registry.register(
        makeModule("tasks", [
          makeService({ path: "/api/tasks", method: "POST", permission: "tasks:create" }),
        ]),
      );

      const auth = new AuthMiddleware(makeMockAuth());
      const rbac = new RbacMiddleware(new StaticPermissionResolver(new Map()));
      const router = new ApiRouter(registry, auth.middleware(), rbac);
      const app = router.buildRoutes(() => mockContext());

      const spec = app.getOpenAPI31Document({
        openapi: "3.1.0",
        info: { title: "test", version: "1.0.0" },
      });

      const postRoute = spec.paths?.["/api/tasks"]?.post;
      expect(postRoute).toBeDefined();
      expect(postRoute!.responses?.["403"]).toBeDefined();
      expect(postRoute!.responses?.["403"]).toHaveProperty("description", "Insufficient permissions");
    });

    it("does not include 403 response for routes without permission", async () => {
      const registry = new ModuleRegistry();
      registry.register(
        makeModule("tasks", [
          makeService({ path: "/api/items", method: "POST" }), // no permission
        ]),
      );

      const auth = new AuthMiddleware(makeMockAuth());
      const rbac = new RbacMiddleware(new StaticPermissionResolver(new Map()));
      const router = new ApiRouter(registry, auth.middleware(), rbac);
      const app = router.buildRoutes(() => mockContext());

      const spec = app.getOpenAPI31Document({
        openapi: "3.1.0",
        info: { title: "test", version: "1.0.0" },
      });

      const postRoute = spec.paths?.["/api/items"]?.post;
      expect(postRoute).toBeDefined();
      expect(postRoute!.responses?.["403"]).toBeUndefined();
    });

    it("does not include 401 or 403 for auth:false routes", async () => {
      const registry = new ModuleRegistry();
      registry.register(
        makeModule("public", [
          makeService({ path: "/api/open", method: "POST", auth: false }),
        ]),
      );

      const auth = new AuthMiddleware(makeMockAuth());
      const rbac = new RbacMiddleware(new StaticPermissionResolver(new Map()));
      const router = new ApiRouter(registry, auth.middleware(), rbac);
      const app = router.buildRoutes(() => mockContext());

      const spec = app.getOpenAPI31Document({
        openapi: "3.1.0",
        info: { title: "test", version: "1.0.0" },
      });

      const postRoute = spec.paths?.["/api/open"]?.post;
      expect(postRoute).toBeDefined();
      expect(postRoute!.responses?.["401"]).toBeUndefined();
      expect(postRoute!.responses?.["403"]).toBeUndefined();
    });
  });
});
