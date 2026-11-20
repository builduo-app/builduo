/**
 * Gateway authentication (D8, contract Builduo's private code §5–§7).
 *
 * Every request to an app's MCP endpoint comes through the Builduo gateway, which verifies the
 * caller's OAuth token, removes anything the client could forge and adds identity headers signed
 * with the app's secret. The app never sees a token: it checks the signature and trusts the
 * headers. A request that reaches the worker any other way has no valid signature and is refused.
 */

export const GATEWAY_HEADERS = {
  userId: "x-builduo-user-id",
  email: "x-builduo-user-email",
  name: "x-builduo-user-name",
  scopes: "x-builduo-scopes",
  tenant: "x-builduo-tenant",
  clientId: "x-builduo-client-id",
  signature: "x-builduo-gateway-signature",
} as const;

/** Signatures older (or newer) than this are replays or clock trouble. */
export const SIGNATURE_WINDOW_SECONDS = 60;

export interface GatewayIdentity {
  /** Pairwise user id: stable for this person in this app, different in every other app (D4). */
  id: string;
  email: string;
  name: string;
  scopes: string[];
  clientId: string;
  /** The data scope (D5): the app itself for now. */
  tenant: string;
}

export class GatewayAuthError extends Error {
  constructor(
    message: string,
    public readonly code: "MISSING" | "MALFORMED" | "STALE" | "BAD_SIGNATURE" | "NOT_CONFIGURED",
  ) {
    super(message);
    this.name = "GatewayAuthError";
  }
}

/** The string the gateway signs (contract §5.4). Header values as sent (name percent-encoded). */
export function gatewaySignedString(
  t: number,
  method: string,
  path: string,
  h: { userId: string; email: string; name: string; scopes: string; tenant: string; clientId: string },
): string {
  return ["v1", String(t), method.toUpperCase(), path, h.userId, h.email, h.name, h.scopes, h.tenant, h.clientId].join("\n");
}

async function hmacHex(secret: string, message: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const mac = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(message));
  return [...new Uint8Array(mac)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/** The secrets the app accepts: current plus, during a rotation, the previous one (contract §7). */
export function gatewaySecrets(env: Record<string, unknown> | undefined): string[] {
  const secrets: string[] = [];
  for (const name of ["BUILDUO_GATEWAY_SECRET", "BUILDUO_GATEWAY_SECRET_PREVIOUS"]) {
    const value = env?.[name];
    if (typeof value === "string" && value.length >= 32) secrets.push(value);
  }
  return secrets;
}

/**
 * Verify the gateway's signature on `request` and return the caller's identity. Throws
 * GatewayAuthError when the headers are missing, malformed, outside the time window or signed
 * with neither secret.
 */
export async function verifyGatewayRequest(
  request: Request,
  secrets: string[],
  now: number = Date.now(),
): Promise<GatewayIdentity> {
  if (secrets.length === 0) {
    throw new GatewayAuthError("BUILDUO_GATEWAY_SECRET is not set", "NOT_CONFIGURED");
  }
  const get = (name: string) => request.headers.get(name) ?? "";
  const signature = get(GATEWAY_HEADERS.signature);
  const userId = get(GATEWAY_HEADERS.userId);
  if (!signature || !userId) throw new GatewayAuthError("Missing gateway identity", "MISSING");

  const match = signature.match(/^t=(\d{1,12}),v1=([0-9a-f]{64})$/);
  if (!match) throw new GatewayAuthError("Malformed gateway signature", "MALFORMED");
  const t = Number(match[1]);
  if (Math.abs(Math.floor(now / 1000) - t) > SIGNATURE_WINDOW_SECONDS) {
    throw new GatewayAuthError("Gateway signature is outside the time window", "STALE");
  }

  const headers = {
    userId,
    email: get(GATEWAY_HEADERS.email),
    name: get(GATEWAY_HEADERS.name),
    scopes: get(GATEWAY_HEADERS.scopes),
    tenant: get(GATEWAY_HEADERS.tenant),
    clientId: get(GATEWAY_HEADERS.clientId),
  };
  const path = new URL(request.url).pathname;
  const message = gatewaySignedString(t, request.method, path, headers);

  let valid = false;
  for (const secret of secrets) {
    if (timingSafeEqual(await hmacHex(secret, message), match[2])) valid = true;
  }
  if (!valid) throw new GatewayAuthError("Gateway signature does not verify", "BAD_SIGNATURE");

  let name = headers.name;
  try {
    name = decodeURIComponent(headers.name);
  } catch {
    // Keep the raw value; the signature already covered it
  }
  return {
    id: userId,
    email: headers.email,
    name,
    scopes: headers.scopes.split(" ").filter(Boolean),
    clientId: headers.clientId,
    tenant: headers.tenant,
  };
}

/** Sign headers the way the gateway does — for tests and local development tools. */
export async function signGatewayHeaders(
  identity: Omit<GatewayIdentity, "scopes"> & { scopes: string[] },
  opts: { secret: string; method: string; path: string; now?: number },
): Promise<Record<string, string>> {
  const t = Math.floor((opts.now ?? Date.now()) / 1000);
  const h = {
    userId: identity.id,
    email: identity.email,
    name: encodeURIComponent(identity.name),
    scopes: identity.scopes.join(" "),
    tenant: identity.tenant,
    clientId: identity.clientId,
  };
  const mac = await hmacHex(opts.secret, gatewaySignedString(t, opts.method, opts.path, h));
  return {
    [GATEWAY_HEADERS.userId]: h.userId,
    [GATEWAY_HEADERS.email]: h.email,
    [GATEWAY_HEADERS.name]: h.name,
    [GATEWAY_HEADERS.scopes]: h.scopes,
    [GATEWAY_HEADERS.tenant]: h.tenant,
    [GATEWAY_HEADERS.clientId]: h.clientId,
    [GATEWAY_HEADERS.signature]: `t=${t},v1=${mac}`,
  };
}
