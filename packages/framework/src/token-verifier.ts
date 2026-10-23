import { JwksClient, JwksError } from "./jwks.js";
import type { JwtClaims } from "./jwks.js";

/**
 * Verifies JWTs issued by Builduo — both its short-lived request tokens and the
 * long-lived API tokens users create for their app.
 *
 * The two are signed with different keys published at different URLs:
 *   - request tokens:  JWKS_URL                      (…/.well-known/jwks.json)
 *   - API tokens:      API_TOKEN_JWKS_URL, default   (…/.well-known/api-token-jwks.json)
 *
 * Older framework builds only know JWKS_URL, so they reject API tokens outright
 * ("no key found for kid") instead of accepting them without the checks below.
 *
 * API tokens must additionally:
 *   - carry `token_use: "api"` and a `jti`
 *   - be addressed to this app (`aud` === JWKS_AUDIENCE, which must be configured)
 *   - be listed in API_TOKEN_IDS (the app's allowlist of active token ids, pushed by
 *     Builduo as a secret; revoking a token removes it from the list)
 */

/** Key ids of Builduo's API-token signing keys start with this. */
export const API_TOKEN_KID_PREFIX = "api-token-";

export interface TokenVerifierOptions {
  /** Builduo's JWKS for request tokens */
  jwksUrl: string;
  /** Expected `iss`; tokens from another issuer are rejected when set */
  issuer?: string;
  /** This app's audience; when set, every token must carry it as `aud` */
  audience?: string;
  /** JWKS for API tokens; defaults to api-token-jwks.json next to jwksUrl */
  apiTokenJwksUrl?: string;
  cacheTtlMs?: number;
}

export interface VerifyOptions {
  /** Raw API_TOKEN_IDS value (comma-separated ids of active API tokens) */
  apiTokenIds?: unknown;
  /** Whether this endpoint accepts API tokens at all (false for Builduo-only endpoints) */
  allowApiTokens?: boolean;
}

export function defaultApiTokenJwksUrl(jwksUrl: string): string {
  return new URL("api-token-jwks.json", jwksUrl).toString();
}

export function parseTokenIds(value: unknown): Set<string> {
  if (typeof value !== "string") return new Set();
  return new Set(
    value
      .split(",")
      .map((id) => id.trim())
      .filter(Boolean),
  );
}

/** Read the (unverified) `kid` only to pick which key set to verify against. */
function peekKid(token: string): string | undefined {
  try {
    const headerB64 = token.split(".")[0] ?? "";
    const json = atob(headerB64.replace(/-/g, "+").replace(/_/g, "/"));
    const kid = JSON.parse(json)?.kid;
    return typeof kid === "string" ? kid : undefined;
  } catch {
    return undefined; // malformed — the real verify reports it
  }
}

export class BuilduoTokenVerifier {
  private requestTokens: JwksClient;
  private apiTokens: JwksClient;
  private issuer?: string;
  private audience?: string;

  constructor(options: TokenVerifierOptions) {
    this.requestTokens = new JwksClient({
      jwksUrl: options.jwksUrl,
      cacheTtlMs: options.cacheTtlMs,
    });
    this.apiTokens = new JwksClient({
      jwksUrl:
        options.apiTokenJwksUrl || defaultApiTokenJwksUrl(options.jwksUrl),
      cacheTtlMs: options.cacheTtlMs,
    });
    this.issuer = options.issuer || undefined;
    this.audience = options.audience || undefined;
  }

  /** Verify a token and return its claims; throws JwksError on any failure. */
  async verify(token: string, options: VerifyOptions = {}): Promise<JwtClaims> {
    const kid = peekKid(token);

    if (kid?.startsWith(API_TOKEN_KID_PREFIX)) {
      if (!options.allowApiTokens) {
        throw new JwksError(
          "API_TOKEN_NOT_ALLOWED",
          "API tokens cannot be used on this endpoint",
        );
      }
      const claims = await this.apiTokens.verify(token);
      if (claims.token_use !== "api" || typeof claims.jti !== "string") {
        throw new JwksError("INVALID_TOKEN", "Not an API token");
      }
      if (!this.audience) {
        throw new JwksError(
          "INVALID_AUDIENCE",
          "API tokens require JWKS_AUDIENCE to be configured",
        );
      }
      this.checkIssuerAndAudience(claims);
      if (!parseTokenIds(options.apiTokenIds).has(claims.jti)) {
        throw new JwksError(
          "TOKEN_REVOKED",
          "API token is revoked or not active for this app",
        );
      }
      return claims;
    }

    const claims = await this.requestTokens.verify(token);
    if (claims.token_use === "api") {
      throw new JwksError(
        "INVALID_TOKEN",
        "API tokens must be signed with an API-token key",
      );
    }
    this.checkIssuerAndAudience(claims);
    return claims;
  }

  private checkIssuerAndAudience(claims: JwtClaims): void {
    if (this.issuer && claims.iss !== this.issuer) {
      throw new JwksError("INVALID_ISSUER", "Token issuer mismatch");
    }
    if (this.audience && claims.aud !== this.audience) {
      throw new JwksError("INVALID_AUDIENCE", "Token audience mismatch");
    }
  }
}
