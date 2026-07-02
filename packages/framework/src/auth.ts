import type { MiddlewareHandler, Context } from "hono";
import { JwksClient, JwksError } from "./jwks.js";
import type { JwtClaims } from "./jwks.js";

// ── Auth Source ─────────────────────────────────────────────────────

/** How the user was authenticated */
export type AuthSource = "session" | "jwks";

// ── AuthUser type ───────────────────────────────────────────────────

/** Authenticated user extracted from a session or JWKS token */
export interface AuthUser {
  id: string;
  email: string;
  name?: string;
  image?: string;
  /** How this user was authenticated */
  authSource: AuthSource;
  /** Permissions carried in the JWT (only set when authSource is 'jwks') */
  jwksPermissions?: string[];
  /** Project ID from JWT claims (only set when authSource is 'jwks') */
  projectId?: string;
  /** Raw JWT claims (only set when authSource is 'jwks') */
  jwksClaims?: JwtClaims;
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

// ── JWKS Config for Dual Auth ───────────────────────────────────────

export interface DualAuthJwksConfig {
  /** Full URL to the JWKS endpoint */
  jwksUrl: string;
  /** Expected `iss` claim. If set, tokens with a different issuer are rejected. */
  issuer?: string;
  /** Expected `aud` claim. If set, tokens with a different audience are rejected. */
  audience?: string;
  /** JWKS cache TTL in ms. Defaults to 10 minutes. */
  cacheTtlMs?: number;
}

// ── Hono context key for the authenticated user ─────────────────────

const AUTH_USER_KEY = "authUser";

/**
 * Dual-auth middleware that accepts either:
 * 1. A valid better-auth session (cookie-based), OR
 * 2. A valid JWKS-signed Bearer token (from the main app)
 *
 * Session auth is tried first. If no session is found and a Bearer token
 * is present, it falls back to JWKS verification. This allows Builduo
 * to call any API route on a child app using signed JWTs while end users
 * continue using session-based authentication.
 *
 * The authenticated user is set on the Hono context with an `authSource`
 * field so downstream handlers can distinguish how the user was authenticated.
 */
export class AuthMiddleware {
  private auth: BetterAuthAPI;
  private jwksClient: JwksClient | null = null;
  private jwksConfig: DualAuthJwksConfig | null = null;

  constructor(auth: BetterAuthAPI, jwksConfig?: DualAuthJwksConfig) {
    this.auth = auth;
    if (jwksConfig) {
      this.jwksConfig = jwksConfig;
      this.jwksClient = new JwksClient({
        jwksUrl: jwksConfig.jwksUrl,
        cacheTtlMs: jwksConfig.cacheTtlMs,
      });
    }
  }

  /**
   * Configure JWKS after construction (useful when env bindings aren't
   * available at construction time, e.g. in Cloudflare Workers).
   */
  configureJwks(config: DualAuthJwksConfig): void {
    this.jwksConfig = config;
    this.jwksClient = new JwksClient({
      jwksUrl: config.jwksUrl,
      cacheTtlMs: config.cacheTtlMs,
    });
  }

  /**
   * Returns a Hono MiddlewareHandler that:
   * 1. Tries session auth (better-auth) first
   * 2. If no session, checks for a Bearer token and verifies via JWKS
   * 3. Returns 401 if neither auth method succeeds
   * 4. Sets the AuthUser on the Hono context with `authSource` field
   */
  middleware(): MiddlewareHandler {
    return async (c, next) => {
      // ── Try session auth first ──────────────────────────────────
      const session = await this.auth.getSession({ headers: c.req.raw.headers });

      if (session?.user) {
        const user: AuthUser = {
          ...session.user,
          authSource: "session",
        };
        c.set(AUTH_USER_KEY, user);
        return next();
      }

      // ── Fall back to JWKS Bearer token ──────────────────────────
      const authHeader = c.req.header("Authorization");
      const bearerToken = authHeader?.startsWith("Bearer ") ? authHeader.slice(7) : null;

      // Also check for token in query params (needed for WebSocket connections
      // where the browser cannot set custom headers)
      const url = new URL(c.req.url);
      const queryToken = url.searchParams.get("token");

      const token = bearerToken || queryToken;

      if (token && this.jwksClient) {

        try {
          const claims = await this.jwksClient.verify(token);

          // Validate issuer
          if (this.jwksConfig?.issuer && claims.iss !== this.jwksConfig.issuer) {
            return c.json(
              { error: "INVALID_ISSUER", message: "Token issuer mismatch" },
              401,
            );
          }

          // Validate audience
          if (this.jwksConfig?.audience && claims.aud !== this.jwksConfig.audience) {
            return c.json(
              { error: "INVALID_AUDIENCE", message: "Token audience mismatch" },
              401,
            );
          }

          // Synthesize an AuthUser from JWT claims
          const user: AuthUser = {
            id: claims.sub,
            email: (claims.email as string) || "",
            name: (claims.name as string) || undefined,
            authSource: "jwks",
            jwksPermissions: claims.permissions ?? [],
            projectId: claims.projectId,
            jwksClaims: claims,
          };

          c.set(AUTH_USER_KEY, user);
          return next();
        } catch (err) {
          if (err instanceof JwksError) {
            return c.json(
              { error: err.code, message: err.message },
              401,
            );
          }
          throw err;
        }
      }

      // ── No valid auth ───────────────────────────────────────────
      return c.json(
        { error: "UNAUTHORIZED", message: "Authentication required" },
        401,
      );
    };
  }

  /**
   * Extract the authenticated user from a raw Request.
   * Used by the orchestrator to get user context outside of Hono middleware.
   * Returns null if the request has no valid session.
   */
  async getUser(request: Request): Promise<AuthUser | null> {
    const session = await this.auth.getSession({ headers: request.headers });
    if (!session?.user) return null;
    return { ...session.user, authSource: "session" };
  }

  /**
   * Extract the AuthUser that was set by the middleware on a Hono Context.
   * Convenience static helper for use inside route handlers.
   */
  static getUserFromContext(c: Context): AuthUser | undefined {
    return c.get(AUTH_USER_KEY);
  }

  /**
   * Check if the authenticated user came in via JWKS (i.e. from Builduo).
   */
  static isJwksAuth(c: Context): boolean {
    const user = AuthMiddleware.getUserFromContext(c);
    return user?.authSource === "jwks";
  }
}
