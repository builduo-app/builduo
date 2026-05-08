import { describe, it, expect, vi } from "vitest";
import { Hono } from "hono";
import { AuthMiddleware } from "./auth.js";
import type { AuthUser, AuthSession, BetterAuthAPI } from "./auth.js";

// ── Helpers ─────────────────────────────────────────────────────────

const fakeUser: AuthUser = {
  id: "user-1",
  email: "alice@example.com",
  name: "Alice",
};

const fakeSession: AuthSession = {
  user: fakeUser,
  session: {
    id: "sess-1",
    userId: "user-1",
    expiresAt: new Date(Date.now() + 3600_000),
  },
};

function makeMockAuth(
  sessionResult: AuthSession | null = fakeSession,
): BetterAuthAPI {
  return {
    getSession: vi.fn().mockResolvedValue(sessionResult),
  };
}

function buildApp(authMiddleware: AuthMiddleware) {
  const app = new Hono();

  // Protected route
  app.use("/protected/*", authMiddleware.middleware());
  app.get("/protected/data", (c) => {
    const user = AuthMiddleware.getUserFromContext(c);
    return c.json({ user });
  });

  // Public route (no middleware)
  app.get("/public", (c) => c.json({ ok: true }));

  return app;
}

// ── Tests ───────────────────────────────────────────────────────────

describe("AuthMiddleware", () => {
  describe("middleware()", () => {
    it("allows authenticated requests and sets user on context", async () => {
      const mockAuth = makeMockAuth(fakeSession);
      const mw = new AuthMiddleware(mockAuth);
      const app = buildApp(mw);

      const res = await app.request("/protected/data", {
        headers: { Cookie: "session=abc" },
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.user).toEqual(fakeUser);
      expect(mockAuth.getSession).toHaveBeenCalledOnce();
    });

    it("returns 401 for unauthenticated requests", async () => {
      const mockAuth = makeMockAuth(null);
      const mw = new AuthMiddleware(mockAuth);
      const app = buildApp(mw);

      const res = await app.request("/protected/data");

      expect(res.status).toBe(401);
      const body = await res.json();
      expect(body.error).toBe("UNAUTHORIZED");
      expect(body.message).toBe("Authentication required");
    });

    it("returns 401 when session exists but user is null", async () => {
      const mockAuth = makeMockAuth({
        user: null as unknown as AuthUser,
        session: fakeSession.session,
      });
      const mw = new AuthMiddleware(mockAuth);
      const app = buildApp(mw);

      const res = await app.request("/protected/data");

      expect(res.status).toBe(401);
    });

    it("does not block public routes", async () => {
      const mockAuth = makeMockAuth(null);
      const mw = new AuthMiddleware(mockAuth);
      const app = buildApp(mw);

      const res = await app.request("/public");

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.ok).toBe(true);
      // getSession should NOT be called for public routes
      expect(mockAuth.getSession).not.toHaveBeenCalled();
    });

    it("passes request headers to better-auth getSession", async () => {
      const mockAuth = makeMockAuth(fakeSession);
      const mw = new AuthMiddleware(mockAuth);
      const app = buildApp(mw);

      await app.request("/protected/data", {
        headers: {
          Authorization: "Bearer tok-123",
          Cookie: "session=xyz",
        },
      });

      const call = (mockAuth.getSession as ReturnType<typeof vi.fn>).mock
        .calls[0][0];
      expect(call.headers).toBeInstanceOf(Headers);
      expect(call.headers.get("authorization")).toBe("Bearer tok-123");
      expect(call.headers.get("cookie")).toBe("session=xyz");
    });
  });

  describe("getUser(request)", () => {
    it("returns the user for an authenticated request", async () => {
      const mockAuth = makeMockAuth(fakeSession);
      const mw = new AuthMiddleware(mockAuth);

      const req = new Request("https://example.com/api", {
        headers: { Cookie: "session=abc" },
      });

      const user = await mw.getUser(req);
      expect(user).toEqual(fakeUser);
      expect(mockAuth.getSession).toHaveBeenCalledOnce();
    });

    it("returns null for an unauthenticated request", async () => {
      const mockAuth = makeMockAuth(null);
      const mw = new AuthMiddleware(mockAuth);

      const req = new Request("https://example.com/api");
      const user = await mw.getUser(req);

      expect(user).toBeNull();
    });

    it("returns null when session has no user", async () => {
      const mockAuth = makeMockAuth({
        user: null as unknown as AuthUser,
        session: fakeSession.session,
      });
      const mw = new AuthMiddleware(mockAuth);

      const req = new Request("https://example.com/api");
      const user = await mw.getUser(req);

      expect(user).toBeNull();
    });

    it("passes request headers to getSession", async () => {
      const mockAuth = makeMockAuth(fakeSession);
      const mw = new AuthMiddleware(mockAuth);

      const req = new Request("https://example.com/api", {
        headers: { Authorization: "Bearer my-token" },
      });

      await mw.getUser(req);

      const call = (mockAuth.getSession as ReturnType<typeof vi.fn>).mock
        .calls[0][0];
      expect(call.headers.get("authorization")).toBe("Bearer my-token");
    });
  });

  describe("getUserFromContext()", () => {
    it("returns the user set by middleware", async () => {
      const mockAuth = makeMockAuth(fakeSession);
      const mw = new AuthMiddleware(mockAuth);
      const app = buildApp(mw);

      const res = await app.request("/protected/data");
      const body = await res.json();

      expect(body.user).toEqual(fakeUser);
    });

    it("returns undefined when middleware has not run", async () => {
      const app = new Hono();
      app.get("/no-auth", (c) => {
        const user = AuthMiddleware.getUserFromContext(c);
        return c.json({ user: user ?? null });
      });

      const res = await app.request("/no-auth");
      const body = await res.json();
      expect(body.user).toBeNull();
    });
  });
});
