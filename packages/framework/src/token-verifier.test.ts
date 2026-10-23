import { describe, it, expect, vi, beforeAll, afterEach } from "vitest";
import { Hono } from "hono";
import { JwksClient } from "./jwks.js";
import {
  BuilduoTokenVerifier,
  defaultApiTokenJwksUrl,
  parseTokenIds,
} from "./token-verifier.js";
import { AuthMiddleware } from "./auth.js";
import { JwksAuthMiddleware } from "./jwks-auth.js";

// ── Helpers ─────────────────────────────────────────────────────────

const JWKS_URL = "https://builduo.example.com/.well-known/jwks.json";
const API_JWKS_URL =
  "https://builduo.example.com/.well-known/api-token-jwks.json";
const REQUEST_KID = "builduo-key-1";
const API_KID = "api-token-key-1";
const AUDIENCE = "proj-a";

function b64url(input: string | ArrayBuffer): string {
  const bytes =
    typeof input === "string"
      ? new TextEncoder().encode(input)
      : new Uint8Array(input);
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary)
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

async function keyPair() {
  return (await crypto.subtle.generateKey(
    {
      name: "RSASSA-PKCS1-v1_5",
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: "SHA-256",
    },
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair;
}

async function sign(
  key: CryptoKey,
  kid: string,
  claims: Record<string, unknown>,
) {
  const input = `${b64url(JSON.stringify({ alg: "RS256", typ: "JWT", kid }))}.${b64url(JSON.stringify(claims))}`;
  const sig = await crypto.subtle.sign(
    "RSASSA-PKCS1-v1_5",
    key,
    new TextEncoder().encode(input),
  );
  return `${input}.${b64url(sig)}`;
}

let requestKeys: CryptoKeyPair;
let apiKeys: CryptoKeyPair;
const now = () => Math.floor(Date.now() / 1000);

/** Builduo's two JWKS documents, served by a fake fetch. */
async function serveJwks() {
  const jwk = async (key: CryptoKey, kid: string) => ({
    ...(await crypto.subtle.exportKey("jwk", key)),
    kid,
    alg: "RS256",
  });
  const docs: Record<string, unknown> = {
    [JWKS_URL]: { keys: [await jwk(requestKeys.publicKey, REQUEST_KID)] },
    [API_JWKS_URL]: { keys: [await jwk(apiKeys.publicKey, API_KID)] },
  };
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) =>
      docs[String(url)]
        ? new Response(JSON.stringify(docs[String(url)]), { status: 200 })
        : new Response("not found", { status: 404 }),
    ),
  );
}

const requestToken = (claims: Record<string, unknown> = {}) =>
  sign(requestKeys.privateKey, REQUEST_KID, {
    sub: "user-1",
    iat: now(),
    exp: now() + 300,
    aud: AUDIENCE,
    ...claims,
  });

const apiToken = (claims: Record<string, unknown> = {}) =>
  sign(apiKeys.privateKey, API_KID, {
    sub: "api-token:tok-1",
    iat: now(),
    aud: AUDIENCE,
    token_use: "api",
    jti: "tok-1",
    permissions: ["*"],
    ...claims,
  });

beforeAll(async () => {
  requestKeys = await keyPair();
  apiKeys = await keyPair();
});

afterEach(() => vi.unstubAllGlobals());

// ── Tests ───────────────────────────────────────────────────────────

describe("token-verifier helpers", () => {
  it("derives the API-token JWKS URL next to the main one", () => {
    expect(defaultApiTokenJwksUrl(JWKS_URL)).toBe(API_JWKS_URL);
  });

  it("parses the comma-separated allowlist", () => {
    expect([...parseTokenIds(" a, b ,,c ")]).toEqual(["a", "b", "c"]);
    expect(parseTokenIds(undefined).size).toBe(0);
  });
});

describe("BuilduoTokenVerifier", () => {
  const verifier = () =>
    new BuilduoTokenVerifier({ jwksUrl: JWKS_URL, audience: AUDIENCE });

  it("accepts a request token addressed to this app", async () => {
    await serveJwks();
    const claims = await verifier().verify(await requestToken());
    expect(claims.sub).toBe("user-1");
  });

  it("rejects a request token for another project", async () => {
    await serveJwks();
    await expect(
      verifier().verify(await requestToken({ aud: "proj-b" })),
    ).rejects.toMatchObject({
      code: "INVALID_AUDIENCE",
    });
  });

  it("accepts an active API token", async () => {
    await serveJwks();
    const claims = await verifier().verify(await apiToken(), {
      apiTokenIds: "tok-0,tok-1",
      allowApiTokens: true,
    });
    expect(claims.sub).toBe("api-token:tok-1");
  });

  it("rejects an API token that is not in the allowlist (revoked)", async () => {
    await serveJwks();
    await expect(
      verifier().verify(await apiToken(), {
        apiTokenIds: "tok-2",
        allowApiTokens: true,
      }),
    ).rejects.toMatchObject({ code: "TOKEN_REVOKED" });
    await expect(
      verifier().verify(await apiToken(), { allowApiTokens: true }),
    ).rejects.toMatchObject({
      code: "TOKEN_REVOKED",
    });
  });

  it("rejects API tokens on endpoints that don't allow them", async () => {
    await serveJwks();
    await expect(
      verifier().verify(await apiToken(), { apiTokenIds: "tok-1" }),
    ).rejects.toMatchObject({
      code: "API_TOKEN_NOT_ALLOWED",
    });
  });

  it("rejects an API token for another project, or when the app has no audience", async () => {
    await serveJwks();
    await expect(
      verifier().verify(await apiToken({ aud: "proj-b" }), {
        apiTokenIds: "tok-1",
        allowApiTokens: true,
      }),
    ).rejects.toMatchObject({ code: "INVALID_AUDIENCE" });
    await expect(
      new BuilduoTokenVerifier({ jwksUrl: JWKS_URL }).verify(await apiToken(), {
        apiTokenIds: "tok-1",
        allowApiTokens: true,
      }),
    ).rejects.toMatchObject({ code: "INVALID_AUDIENCE" });
  });

  it("rejects tokens that mix the two key sets", async () => {
    await serveJwks();
    // API-token kid but missing token_use
    await expect(
      verifier().verify(await apiToken({ token_use: undefined }), {
        apiTokenIds: "tok-1",
        allowApiTokens: true,
      }),
    ).rejects.toMatchObject({ code: "INVALID_TOKEN" });
    // Request key claiming to be an API token
    await expect(
      verifier().verify(await requestToken({ token_use: "api", jti: "tok-1" })),
    ).rejects.toMatchObject({
      code: "INVALID_TOKEN",
    });
    // API-token kid signed with the request key: signature check against the API key set fails
    const forged = await sign(requestKeys.privateKey, API_KID, {
      sub: "x",
      iat: now(),
      aud: AUDIENCE,
      token_use: "api",
      jti: "tok-1",
    });
    await expect(
      verifier().verify(forged, { apiTokenIds: "tok-1", allowApiTokens: true }),
    ).rejects.toMatchObject({
      code: "INVALID_SIGNATURE",
    });
  });

  it("old framework builds (main JWKS only) reject API tokens", async () => {
    await serveJwks();
    const oldClient = new JwksClient({ jwksUrl: JWKS_URL });
    await expect(oldClient.verify(await apiToken())).rejects.toMatchObject({
      code: "KEY_NOT_FOUND",
    });
  });
});

describe("middleware wiring", () => {
  const env = { API_TOKEN_IDS: "tok-1" };

  function apiRoutesApp() {
    const auth = new AuthMiddleware({ getSession: async () => null });
    auth.configureJwks({ jwksUrl: JWKS_URL, audience: AUDIENCE });
    const app = new Hono();
    app.get("/api/notes", auth.middleware(), (c) =>
      c.json({ user: AuthMiddleware.getUserFromContext(c) }),
    );
    return app;
  }

  it("API routes accept an active API token as a jwks user", async () => {
    await serveJwks();
    const res = await apiRoutesApp().request(
      "/api/notes",
      { headers: { Authorization: `Bearer ${await apiToken()}` } },
      env,
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as any;
    expect(body.user).toMatchObject({
      id: "api-token:tok-1",
      authSource: "jwks",
      jwksPermissions: ["*"],
    });
  });

  it("API routes reject a revoked API token with 401", async () => {
    await serveJwks();
    const res = await apiRoutesApp().request(
      "/api/notes",
      { headers: { Authorization: `Bearer ${await apiToken()}` } },
      { API_TOKEN_IDS: "" },
    );
    expect(res.status).toBe(401);
    expect(await res.json()).toMatchObject({ error: "TOKEN_REVOKED" });
  });

  it("the external (Builduo-only) API rejects API tokens but accepts request tokens", async () => {
    await serveJwks();
    const jwksAuth = new JwksAuthMiddleware({
      jwksUrl: JWKS_URL,
      audience: AUDIENCE,
    });
    const app = new Hono();
    app.get("/api/external/db/tables", jwksAuth.middleware(), (c) =>
      c.json({ ok: true }),
    );

    const withApiToken = await app.request(
      "/api/external/db/tables",
      { headers: { Authorization: `Bearer ${await apiToken()}` } },
      env,
    );
    expect(withApiToken.status).toBe(401);
    expect(await withApiToken.json()).toMatchObject({
      error: "API_TOKEN_NOT_ALLOWED",
    });

    const withRequestToken = await app.request(
      "/api/external/db/tables",
      { headers: { Authorization: `Bearer ${await requestToken()}` } },
      env,
    );
    expect(withRequestToken.status).toBe(200);
  });
});
