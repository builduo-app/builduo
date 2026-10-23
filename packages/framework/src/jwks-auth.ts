import type { MiddlewareHandler, Context } from "hono";
import { JwksError } from "./jwks.js";
import type { JwtClaims } from "./jwks.js";
import { BuilduoTokenVerifier } from "./token-verifier.js";

// ── Hono context key ────────────────────────────────────────────────

const JWKS_USER_KEY = "jwksUser";

// ── Types ───────────────────────────────────────────────────────────

export interface JwksAuthOptions {
  /** Full URL to the main app's JWKS endpoint */
  jwksUrl: string;
  /** Expected `iss` claim. If set, tokens with a different issuer are rejected. */
  issuer?: string;
  /** Expected `aud` claim. If set, tokens with a different audience are rejected. */
  audience?: string;
  /** JWKS for Builduo API tokens; defaults to api-token-jwks.json next to jwksUrl */
  apiTokenJwksUrl?: string;
  /**
   * Accept user-created API tokens. Off by default: endpoints behind this middleware
   * (e.g. /api/external/*) are Builduo's own admin channel.
   */
  allowApiTokens?: boolean;
  /** JWKS cache TTL in ms. Defaults to 10 minutes. */
  cacheTtlMs?: number;
}

/**
 * Middleware that authenticates requests from the main app using
 * JWKS-verified JWTs (RS256).
 *
 * Usage:
 * ```ts
 * const jwksAuth = new JwksAuthMiddleware({
 *   jwksUrl: env.JWKS_URL,  // e.g. https://app.example.com/.well-known/jwks.json
 *   issuer: "https://app.example.com",
 *   audience: "project-abc123",
 * });
 *
 * app.use("/api/external/*", jwksAuth.middleware());
 * ```
 */
export class JwksAuthMiddleware {
  private verifier: BuilduoTokenVerifier;
  private allowApiTokens: boolean;

  constructor(options: JwksAuthOptions) {
    this.verifier = new BuilduoTokenVerifier(options);
    this.allowApiTokens = options.allowApiTokens ?? false;
  }

  /**
   * Returns a Hono MiddlewareHandler that:
   * 1. Extracts `Authorization: Bearer <token>` from the request
   * 2. Verifies the JWT signature against the JWKS public keys
   * 3. Validates issuer and audience claims if configured
   * 4. Sets the decoded claims on the Hono context for downstream use
   * 5. Returns 401 if missing/invalid
   */
  middleware(): MiddlewareHandler {
    return async (c, next) => {
      const authHeader = c.req.header("Authorization");

      if (!authHeader?.startsWith("Bearer ")) {
        return c.json(
          { error: "UNAUTHORIZED", message: "Missing Bearer token" },
          401,
        );
      }

      const token = authHeader.slice(7);

      try {
        // Issuer/audience (and API-token rules) are checked by the verifier
        const claims = await this.verifier.verify(token, {
          apiTokenIds: (c.env as Record<string, unknown> | undefined)?.API_TOKEN_IDS,
          allowApiTokens: this.allowApiTokens,
        });

        c.set(JWKS_USER_KEY, claims);
        await next();
      } catch (err) {
        if (err instanceof JwksError) {
          return c.json(
            { error: err.code, message: err.message },
            401,
          );
        }
        throw err;
      }
    };
  }

  /**
   * Extract the JWKS-verified claims from a Hono context.
   * Returns undefined if the request wasn't authenticated via JWKS.
   */
  static getClaimsFromContext(c: Context): JwtClaims | undefined {
    return c.get(JWKS_USER_KEY);
  }
}
