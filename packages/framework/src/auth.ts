import type { MiddlewareHandler, Context } from "hono";

// ── AuthUser type ───────────────────────────────────────────────────

/** Authenticated user extracted from a better-auth session */
export interface AuthUser {
  id: string;
  email: string;
  name?: string;
  image?: string;
  [key: string]: unknown;
}

/** Session data returned by better-auth */
export interface AuthSession {
  user: AuthUser;
  session: {
    id: string;
    userId: string;
    expiresAt: Date;
    [key: string]: unknown;
  };
}

/**
 * The shape of a better-auth instance's API that we depend on.
 * This keeps the middleware decoupled from the concrete betterAuth() call,
 * which is created at app startup with the real database connection.
 */
export interface BetterAuthAPI {
  getSession: (ctx: { headers: Headers }) => Promise<AuthSession | null>;
}

// ── Hono context key for the authenticated user ─────────────────────

const AUTH_USER_KEY = "authUser";

/**
 * Middleware that enforces better-auth session authentication on
 * protected Hono routes and injects the authenticated user into
 * the Hono context for downstream handlers.
 */
export class AuthMiddleware {
  constructor(private auth: BetterAuthAPI) {}

  /**
   * Returns a Hono MiddlewareHandler that:
   * 1. Extracts session from the request via better-auth
   * 2. Returns 401 if no valid session exists
   * 3. Sets the AuthUser on the Hono context for downstream use
   */
  middleware(): MiddlewareHandler {
    const auth = this.auth;

    return async (c, next) => {
      const session = await auth.getSession({ headers: c.req.raw.headers });

      if (!session?.user) {
        return c.json(
          { error: "UNAUTHORIZED", message: "Authentication required" },
          401,
        );
      }

      c.set(AUTH_USER_KEY, session.user);
      await next();
    };
  }

  /**
   * Extract the authenticated user from a raw Request.
   * Used by the orchestrator to get user context outside of Hono middleware.
   * Returns null if the request has no valid session.
   */
  async getUser(request: Request): Promise<AuthUser | null> {
    const session = await this.auth.getSession({ headers: request.headers });
    return session?.user ?? null;
  }

  /**
   * Extract the AuthUser that was set by the middleware on a Hono Context.
   * Convenience static helper for use inside route handlers.
   */
  static getUserFromContext(c: Context): AuthUser | undefined {
    return c.get(AUTH_USER_KEY);
  }
}
