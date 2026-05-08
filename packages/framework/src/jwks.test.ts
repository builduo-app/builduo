import { describe, it, expect, vi, beforeEach } from "vitest";
import { JwksClient, JwksError } from "./jwks.js";

// ── Helpers ─────────────────────────────────────────────────────────

/** Generate an RSA key pair for testing */
async function generateTestKeyPair() {
  const keyPair = await crypto.subtle.generateKey(
    { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
    true,
    ["sign", "verify"],
  );
  return keyPair as CryptoKeyPair;
}

/** Export a CryptoKey to JWK format */
async function exportPublicJwk(key: CryptoKey, kid: string) {
  const jwk = await crypto.subtle.exportKey("jwk", key);
  return { ...jwk, kid, alg: "RS256" };
}

/** Base64URL encode */
function base64UrlEncode(input: string): string {
  return btoa(input).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function arrayBufferToBase64Url(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** Create a signed JWT for testing */
async function createTestJwt(
  privateKey: CryptoKey,
  kid: string,
  claims: Record<string, unknown>,
) {
  const header = base64UrlEncode(JSON.stringify({ alg: "RS256", typ: "JWT", kid }));
  const payload = base64UrlEncode(JSON.stringify(claims));
  const data = new TextEncoder().encode(`${header}.${payload}`);
  const signature = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", privateKey, data);
  return `${header}.${payload}.${arrayBufferToBase64Url(signature)}`;
}

// ── Tests ───────────────────────────────────────────────────────────

describe("JwksClient", () => {
  let keyPair: CryptoKeyPair;
  const kid = "test-key-1";
  const jwksUrl = "https://main-app.example.com/.well-known/jwks.json";

  beforeEach(async () => {
    keyPair = await generateTestKeyPair();
    vi.restoreAllMocks();
  });

  async function mockJwksEndpoint() {
    const publicJwk = await exportPublicJwk(keyPair.publicKey, kid);
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ keys: [publicJwk] }), { status: 200 }),
    ));
  }

  it("verifies a valid JWT", async () => {
    await mockJwksEndpoint();

    const now = Math.floor(Date.now() / 1000);
    const token = await createTestJwt(keyPair.privateKey, kid, {
      sub: "user-123",
      iat: now,
      exp: now + 300,
      iss: "https://main-app.example.com",
      projectId: "proj-abc",
    });

    const client = new JwksClient({ jwksUrl });
    const claims = await client.verify(token);

    expect(claims.sub).toBe("user-123");
    expect(claims.projectId).toBe("proj-abc");
    expect(claims.iss).toBe("https://main-app.example.com");
  });

  it("rejects an expired JWT", async () => {
    await mockJwksEndpoint();

    const now = Math.floor(Date.now() / 1000);
    const token = await createTestJwt(keyPair.privateKey, kid, {
      sub: "user-123",
      iat: now - 600,
      exp: now - 300,
    });

    const client = new JwksClient({ jwksUrl });
    await expect(client.verify(token)).rejects.toThrow(JwksError);
    await expect(client.verify(token)).rejects.toThrow("expired");
  });

  it("rejects a JWT with wrong signature", async () => {
    await mockJwksEndpoint();

    // Sign with a different key
    const otherKeyPair = await generateTestKeyPair();
    const now = Math.floor(Date.now() / 1000);
    const token = await createTestJwt(otherKeyPair.privateKey, kid, {
      sub: "user-123",
      iat: now,
      exp: now + 300,
    });

    const client = new JwksClient({ jwksUrl });
    await expect(client.verify(token)).rejects.toThrow("signature");
  });

  it("rejects a malformed JWT", async () => {
    const client = new JwksClient({ jwksUrl });
    await expect(client.verify("not.a.valid.jwt.at.all")).rejects.toThrow("Malformed");
    await expect(client.verify("only-one-part")).rejects.toThrow("Malformed");
  });

  it("rejects a JWT with unknown kid", async () => {
    await mockJwksEndpoint();

    const now = Math.floor(Date.now() / 1000);
    const token = await createTestJwt(keyPair.privateKey, "unknown-kid", {
      sub: "user-123",
      iat: now,
      exp: now + 300,
    });

    const client = new JwksClient({ jwksUrl });
    await expect(client.verify(token)).rejects.toThrow("No key found");
  });

  it("caches keys and reuses them", async () => {
    await mockJwksEndpoint();

    const now = Math.floor(Date.now() / 1000);
    const client = new JwksClient({ jwksUrl });

    const token1 = await createTestJwt(keyPair.privateKey, kid, {
      sub: "user-1", iat: now, exp: now + 300,
    });
    const token2 = await createTestJwt(keyPair.privateKey, kid, {
      sub: "user-2", iat: now, exp: now + 300,
    });

    await client.verify(token1);
    await client.verify(token2);

    // fetch should only be called once (keys cached)
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("throws when JWKS endpoint returns an error", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(
      new Response("Not Found", { status: 404 }),
    ));

    const now = Math.floor(Date.now() / 1000);
    const token = await createTestJwt(keyPair.privateKey, kid, {
      sub: "user-123", iat: now, exp: now + 300,
    });

    const client = new JwksClient({ jwksUrl });
    await expect(client.verify(token)).rejects.toThrow("Failed to fetch JWKS");
  });
});
