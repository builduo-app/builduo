// GENERATED from packages/framework/src/gateway-contract.ts by 'pnpm run sync'. Do not edit:
// tests fail when this copy drifts.
/**
 * The gateway contract: the identity headers a gateway signs and an app verifies, the HMAC they
 * use, platform-internal paths and job signatures.
 *
 * Shared by the gateways (which sign) and the framework (which verifies); @buildee/gateway and
 * @buildee/gateway-auth ship generated copies. It must stay dependency-free (no imports) so a
 * gateway can use it without the framework runtime. Web Crypto only (Workers, Node 20+).
 */

// ── Identity headers (§5.4) ─────────────────────────────────────────

export const GATEWAY_HEADERS = {
  userId: "x-builduo-user-id",
  email: "x-builduo-user-email",
  name: "x-builduo-user-name",
  scopes: "x-builduo-scopes",
  tenant: "x-builduo-tenant",
  clientId: "x-builduo-client-id",
  signature: "x-builduo-gateway-signature",
} as const;

/** Every client-supplied header with this prefix is removed by the gateway. */
export const GATEWAY_HEADER_PREFIX = "x-builduo-";

/** Signatures older (or newer) than this are replays or clock trouble. */
export const SIGNATURE_WINDOW_SECONDS = 60;

/** Header values as sent: `name` is percent-encoded UTF-8, `scopes` space-separated. */
export interface GatewayHeaderValues {
  userId: string;
  email: string;
  name: string;
  scopes: string;
  tenant: string;
  clientId: string;
}

/** The caller as the gateway vouches for them (decoded). */
export interface GatewayIdentity {
  /** Pairwise user id: stable for this person in this app, different in every other app. */
  id: string;
  email: string;
  name: string;
  scopes: string[];
  clientId: string;
  /** The data scope: the app itself for now. */
  tenant: string;
}

/** The string the gateway signs. */
export function gatewaySignedString(t: number, method: string, path: string, h: GatewayHeaderValues): string {
  return ["v1", String(t), method.toUpperCase(), path, h.userId, h.email, h.name, h.scopes, h.tenant, h.clientId].join("\n");
}

export async function hmacSha256Hex(secret: string, message: string): Promise<string> {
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

/** Constant-time string comparison (for signatures). */
export function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/** Signed identity headers for a request (gateway side). Signs with `secret` (the newest). */
export async function signGatewayHeaders(
  identity: GatewayIdentity,
  opts: { secret: string; method: string; path: string; now?: number },
): Promise<Record<string, string>> {
  const t = Math.floor((opts.now ?? Date.now()) / 1000);
  const h: GatewayHeaderValues = {
    userId: identity.id,
    email: identity.email,
    name: encodeURIComponent(identity.name),
    scopes: identity.scopes.join(" "),
    tenant: identity.tenant,
    clientId: identity.clientId,
  };
  const mac = await hmacSha256Hex(opts.secret, gatewaySignedString(t, opts.method, opts.path, h));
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

export class GatewaySignatureError extends Error {
  constructor(
    message: string,
    public readonly code: "MISSING" | "MALFORMED" | "STALE" | "BAD_SIGNATURE" | "NOT_CONFIGURED",
  ) {
    super(message);
    this.name = "GatewaySignatureError";
  }
}

/**
 * Check the signature on a request's headers (app side) against any of `secrets` (current and,
 * during a rotation, previous) and return the decoded identity. Throws GatewaySignatureError.
 */
export async function verifyGatewayHeaders(
  headers: { get(name: string): string | null },
  request: { method: string; path: string },
  secrets: string[],
  now: number = Date.now(),
): Promise<GatewayIdentity> {
  if (secrets.length === 0) throw new GatewaySignatureError("No gateway secret is configured", "NOT_CONFIGURED");
  const get = (name: string) => headers.get(name) ?? "";
  const signature = get(GATEWAY_HEADERS.signature);
  const userId = get(GATEWAY_HEADERS.userId);
  if (!signature || !userId) throw new GatewaySignatureError("Missing gateway identity", "MISSING");

  const match = signature.match(/^t=(\d{1,12}),v1=([0-9a-f]{64})$/);
  if (!match) throw new GatewaySignatureError("Malformed gateway signature", "MALFORMED");
  const t = Number(match[1]);
  if (Math.abs(Math.floor(now / 1000) - t) > SIGNATURE_WINDOW_SECONDS) {
    throw new GatewaySignatureError("Gateway signature is outside the time window", "STALE");
  }

  const h: GatewayHeaderValues = {
    userId,
    email: get(GATEWAY_HEADERS.email),
    name: get(GATEWAY_HEADERS.name),
    scopes: get(GATEWAY_HEADERS.scopes),
    tenant: get(GATEWAY_HEADERS.tenant),
    clientId: get(GATEWAY_HEADERS.clientId),
  };
  const message = gatewaySignedString(t, request.method, request.path, h);
  let valid = false;
  for (const secret of secrets) {
    if (timingSafeEqual(await hmacSha256Hex(secret, message), match[2])) valid = true;
  }
  if (!valid) throw new GatewaySignatureError("Gateway signature does not verify", "BAD_SIGNATURE");

  let name = h.name;
  try {
    name = decodeURIComponent(h.name);
  } catch {
    // Keep the raw value; the signature already covered it
  }
  return { id: userId, email: h.email, name, scopes: h.scopes.split(" ").filter(Boolean), clientId: h.clientId, tenant: h.tenant };
}

// ── Internal paths and queued jobs ──────────────────────────────────

/**
 * Paths under this prefix (e.g. `/__jobs`) are platform-internal: the gateway never forwards
 * them, so they are reachable only through the dispatch namespace (the queue-consumer router).
 */
export const INTERNAL_PATH_PREFIX = "/__";

/** Whether a request path is platform-internal (checked on the decoded, slash-collapsed path). */
export function isInternalPath(pathname: string): boolean {
  let decoded = pathname;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    // Undecodable paths are checked as sent
  }
  return decoded.replace(/\/{2,}/g, "/").toLowerCase().startsWith(INTERNAL_PATH_PREFIX);
}

/** Header the router uses to pass a job's signature to the app's `/__jobs`. */
export const JOB_SIGNATURE_HEADER = "x-builduo-job-signature";

/**
 * The string an app signs when it enqueues a job. `scriptName` is the worker the job must run
 * on: an app signs with its own secret, so a job naming another app's worker never verifies
 * there (the job queue is shared by every app).
 */
export function jobSignedString(scriptName: string, handler: string, payload: unknown): string {
  return ["job-v1", scriptName, handler, JSON.stringify(payload ?? null)].join("\n");
}

/** Signature for a job (app side, at enqueue). */
export async function signJob(secret: string, scriptName: string, handler: string, payload: unknown): Promise<string> {
  return `v1=${await hmacSha256Hex(secret, jobSignedString(scriptName, handler, payload))}`;
}

/** Whether `signature` was made by this app (`scriptName` is the app's own worker name). */
export async function verifyJob(
  signature: string | null,
  scriptName: string,
  handler: string,
  payload: unknown,
  secrets: string[],
): Promise<boolean> {
  const match = signature?.match(/^v1=([0-9a-f]{64})$/);
  if (!match || !scriptName || secrets.length === 0) return false;
  const message = jobSignedString(scriptName, handler, payload);
  let valid = false;
  for (const secret of secrets) {
    if (timingSafeEqual(await hmacSha256Hex(secret, message), match[1])) valid = true;
  }
  return valid;
}
