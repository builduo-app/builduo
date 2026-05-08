/**
 * JWKS (JSON Web Key Set) client for verifying JWTs signed by the main app.
 *
 * Fetches public keys from the main app's /.well-known/jwks.json endpoint,
 * caches them, and uses the Web Crypto API (available in Cloudflare Workers)
 * to verify RS256 JWT signatures.
 */

// ── Types ───────────────────────────────────────────────────────────

/** A single JSON Web Key (RSA public key) */
export interface JsonWebKeyRSA {
  kty: "RSA";
  kid: string;
  alg: string;
  n: string;
  e: string;
  use?: string;
}

/** The JWKS response shape from /.well-known/jwks.json */
export interface JwksResponse {
  keys: JsonWebKeyRSA[];
}

/** Standard JWT claims we expect from the main app */
export interface JwtClaims {
  /** Subject — typically the user ID on the main app */
  sub: string;
  /** Issued at (unix seconds) */
  iat: number;
  /** Expiration (unix seconds) */
  exp: number;
  /** Issuer — the main app's origin */
  iss?: string;
  /** Audience — this generated app's identifier */
  aud?: string;
  /** Project ID this token is scoped to */
  projectId?: string;
  /** Permissions granted via the main app's RBAC */
  permissions?: string[];
  /** Any additional claims */
  [key: string]: unknown;
}

// ── JWKS Client ─────────────────────────────────────────────────────

export interface JwksClientOptions {
  /** Full URL to the JWKS endpoint, e.g. https://app.example.com/.well-known/jwks.json */
  jwksUrl: string;
  /** How long to cache the JWKS (in ms). Defaults to 10 minutes. */
  cacheTtlMs?: number;
}

export class JwksClient {
  private jwksUrl: string;
  private cacheTtlMs: number;
  private cachedKeys: Map<string, CryptoKey> = new Map();
  private lastFetchedAt = 0;

  constructor(options: JwksClientOptions) {
    this.jwksUrl = options.jwksUrl;
    this.cacheTtlMs = options.cacheTtlMs ?? 10 * 60 * 1000; // 10 min
  }

  /**
   * Verify a JWT string and return its decoded claims.
   * Throws if the token is invalid, expired, or the signature doesn't match.
   */
  async verify(token: string): Promise<JwtClaims> {
    const parts = token.split(".");
    if (parts.length !== 3) {
      throw new JwksError("INVALID_TOKEN", "Malformed JWT: expected 3 parts");
    }

    const [headerB64, payloadB64, signatureB64] = parts;

    // Decode header to get kid
    const header = JSON.parse(base64UrlDecode(headerB64));
    if (header.alg !== "RS256") {
      throw new JwksError(
        "UNSUPPORTED_ALGORITHM",
        `Unsupported algorithm: ${header.alg}. Only RS256 is supported.`,
      );
    }

    const kid: string | undefined = header.kid;
    if (!kid) {
      throw new JwksError("MISSING_KID", "JWT header is missing 'kid' claim");
    }

    // Get the public key for this kid
    const publicKey = await this.getKey(kid);

    // Verify signature
    const data = new TextEncoder().encode(`${headerB64}.${payloadB64}`);
    const signature = base64UrlToArrayBuffer(signatureB64);

    const valid = await crypto.subtle.verify(
      { name: "RSASSA-PKCS1-v1_5" },
      publicKey,
      signature,
      data,
    );

    if (!valid) {
      throw new JwksError("INVALID_SIGNATURE", "JWT signature verification failed");
    }

    // Decode and validate claims
    const claims: JwtClaims = JSON.parse(base64UrlDecode(payloadB64));

    const now = Math.floor(Date.now() / 1000);
    if (claims.exp && claims.exp < now) {
      throw new JwksError("TOKEN_EXPIRED", "JWT has expired");
    }
    if (claims.iat && claims.iat > now + 60) {
      // Allow 60s clock skew
      throw new JwksError("TOKEN_NOT_YET_VALID", "JWT issued in the future");
    }

    return claims;
  }

  /**
   * Get a CryptoKey by kid, fetching/refreshing the JWKS if needed.
   */
  private async getKey(kid: string): Promise<CryptoKey> {
    // Try cache first
    if (this.cachedKeys.has(kid) && !this.isCacheStale()) {
      return this.cachedKeys.get(kid)!;
    }

    // Fetch fresh keys
    await this.fetchKeys();

    const key = this.cachedKeys.get(kid);
    if (!key) {
      throw new JwksError(
        "KEY_NOT_FOUND",
        `No key found for kid "${kid}" in JWKS`,
      );
    }
    return key;
  }

  private isCacheStale(): boolean {
    return Date.now() - this.lastFetchedAt > this.cacheTtlMs;
  }

  private async fetchKeys(): Promise<void> {
    const response = await fetch(this.jwksUrl);
    if (!response.ok) {
      throw new JwksError(
        "JWKS_FETCH_FAILED",
        `Failed to fetch JWKS from ${this.jwksUrl}: ${response.status} ${response.statusText}`,
      );
    }

    const jwks: JwksResponse = await response.json();
    if (!jwks.keys || !Array.isArray(jwks.keys)) {
      throw new JwksError("INVALID_JWKS", "JWKS response missing 'keys' array");
    }

    // Import each key into the Web Crypto API
    const newKeys = new Map<string, CryptoKey>();
    for (const jwk of jwks.keys) {
      if (jwk.kty !== "RSA" || !jwk.kid) continue;

      const cryptoKey = await crypto.subtle.importKey(
        "jwk",
        { kty: jwk.kty, n: jwk.n, e: jwk.e, alg: jwk.alg || "RS256" },
        { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
        false,
        ["verify"],
      );
      newKeys.set(jwk.kid, cryptoKey);
    }

    this.cachedKeys = newKeys;
    this.lastFetchedAt = Date.now();
  }
}

// ── Error ───────────────────────────────────────────────────────────

export class JwksError extends Error {
  public readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "JwksError";
    this.code = code;
  }
}

// ── Base64URL Helpers ───────────────────────────────────────────────

function base64UrlDecode(input: string): string {
  const padded = input.replace(/-/g, "+").replace(/_/g, "/");
  const pad = padded.length % 4 === 0 ? "" : "=".repeat(4 - (padded.length % 4));
  return atob(padded + pad);
}

function base64UrlToArrayBuffer(input: string): ArrayBuffer {
  const binary = base64UrlDecode(input);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes.buffer;
}
