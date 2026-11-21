import type { MiddlewareHandler, Context } from "hono";
import { JwksError } from "./jwks.js";
import type { JwtClaims } from "./jwks.js";
import { BuilduoTokenVerifier } from "./token-verifier.js";

// ── Auth Source ─────────────────────────────────────────────────────

/**
 * How the user was authenticated:
 * - "gateway": a person calling the app's MCP tools through the Builduo gateway (signed headers)
 * - "jwks": Builduo itself, or a Builduo API token, calling the app's API routes
 */
export type AuthSource = "gateway" | "jwks";

// ── AuthUser type ───────────────────────────────────────────────────

export interface AuthUser {
  /** For "gateway": the pairwise id of this person in this app (D4). */
  id: string;
  email: string;
  name?: string;
  authSource: AuthSource;
  /** Granted scopes (gateway: the token's `scope`, e.g. ["mcp:tools"]). */
  scopes?: string[];
  /** OAuth client the person connected with (gateway only). */
  clientId?: string;
  /** Permissions carried in the JWT (only set when authSource is 'jwks') */
  jwksPermissions?: string[];
  /** Project ID from JWT claims (only set when authSource is 'jwks') */
  projectId?: string;
  /** Raw JWT claims (only set when authSource is 'jwks') */
  jwksClaims?: JwtClaims;
  [key: string]: unknown;
}

// ── JWKS config ─────────────────────────────────────────────────────

export interface DualAuthJwksConfig {
  /** Full URL to the JWKS endpoint */
  jwksUrl: string;
  /** Expected `iss` claim. If set, tokens with a different issuer are rejected. */
  issuer?: string;
  /** Expected `aud` claim. If set, tokens with a different audience are rejected. */
  audience?: string;
  /** JWKS for Builduo API tokens; defaults to api-token-jwks.json next to jwksUrl */
  apiTokenJwksUrl?: string;
  /** JWKS cache TTL in ms. Defaults to 10 minutes. */
  cacheTtlMs?: number;
}

const AUTH_USER_KEY = "authUser";

/**
 * Bearer auth for the app's API routes: a Builduo-signed JWT (Builduo calling the app) or a
 * Builduo API token. Apps have no user accounts of their own (D19); people reach tools over MCP
 * through the gateway instead (see gateway-auth.ts).
 */
export class AuthMiddleware {
  private verifier: BuilduoTokenVerifier | null = null;

  constructor(jwksConfig?: DualAuthJwksConfig) {
    if (jwksConfig) this.configureJwks(jwksConfig);
  }

  /** Configure JWKS once env bindings are known (Cloudflare Workers). */
  configureJwks(config: DualAuthJwksConfig): void {
    this.verifier = new BuilduoTokenVerifier(config);
  }

  get hasJwks(): boolean {
    return this.verifier !== null;
  }

  /**
   * Verify a Builduo-issued Bearer token (request token or API token). `env` supplies
   * API_TOKEN_IDS, the allowlist of active API tokens.
   */
  async verifyToken(token: string, env: unknown): Promise<AuthUser> {
    if (!this.verifier) throw new JwksError("JWKS_NOT_CONFIGURED", "JWKS is not configured");
    const claims = await this.verifier.verify(token, {
      apiTokenIds: (env as Record<string, unknown> | undefined)?.API_TOKEN_IDS,
      allowApiTokens: true,
    });
    return {
      id: claims.sub,
      email: (claims.email as string) || "",
      name: (claims.name as string) || undefined,
      authSource: "jwks",
      jwksPermissions: claims.permissions ?? [],
      projectId: claims.projectId,
      jwksClaims: claims,
    };
  }

  /** 401 unless the request carries a valid Builduo Bearer token. */
  middleware(): MiddlewareHandler {
    return async (c, next) => {
      const authHeader = c.req.header("Authorization");
      const token = authHeader?.startsWith("Bearer ") ? authHeader.slice(7) : null;

      if (token && this.verifier) {
        try {
          const user = await this.verifyToken(token, c.env);
          c.set(AUTH_USER_KEY, user);
          return next();
        } catch (err) {
          if (err instanceof JwksError) {
            return c.json({ error: err.code, message: err.message }, 401);
          }
          throw err;
        }
      }

      return c.json({ error: "UNAUTHORIZED", message: "Authentication required" }, 401);
    };
  }

  static getUserFromContext(c: Context): AuthUser | undefined {
    return c.get(AUTH_USER_KEY);
  }

  static isJwksAuth(c: Context): boolean {
    return AuthMiddleware.getUserFromContext(c)?.authSource === "jwks";
  }
}
