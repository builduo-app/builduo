import type { Context } from "hono";
import { BUILDUO_PRINCIPAL, GatewayAuthError, gatewaySecrets, verifyGatewayRequest } from "./gateway-auth.js";

// ── Auth Source ─────────────────────────────────────────────────────
/**
 * Who vouched for the caller. Every request reaches the app through the gateway, which verifies
 * tokens and signs the caller (D8, D39); the app holds no token verification of its own.
 * - "gateway": a person (MCP tools, API routes), with their pairwise id in this app
 * - "builduo": Builduo itself, on the admin channel (`/api/external/*`) only
 */
export type AuthSource = "gateway" | "builduo";

// ── AuthUser type ───────────────────────────────────────────────────
export interface AuthUser {
  /** For "gateway": the pairwise id of this person in this app (D4). */
  id: string;
  email: string;
  name?: string;
  authSource: AuthSource;
  /** Granted scopes (the ones the person holds now, e.g. ["mcp:tools"]). */
  scopes?: string[];
  /** OAuth client the person connected with (`api-token:<id>` for a Builduo API token). */
  clientId?: string;
  [key: string]: unknown;
}

const AUTH_USER_KEY = "authUser";

/** The caller the gateway signed for this request, once `authenticate` let it through. */
export function userFromContext(c: Context): AuthUser | undefined {
  return (c as any).get(AUTH_USER_KEY) as AuthUser | undefined;
}

/**
 * Check the gateway's signature and put the caller on the context (`authUser`, `tenant`).
 * Returns null when it verifies, else why not (the caller answers 401). `principal`: the one
 * non-person caller allowed on this path (BUILDUO_PRINCIPAL on the admin channel); unset, only a
 * person is.
 */
export async function authenticate(c: Context, principal?: typeof BUILDUO_PRINCIPAL): Promise<string | null> {
  try {
    const identity = await verifyGatewayRequest(
      c.req.raw,
      gatewaySecrets(c.env as unknown as Record<string, unknown>),
      Date.now(),
      principal,
    );
    const user: AuthUser = {
      id: identity.id,
      email: identity.email,
      name: identity.name || undefined,
      authSource: principal ? "builduo" : "gateway",
      scopes: identity.scopes,
      clientId: identity.clientId,
    };
    (c as any).set(AUTH_USER_KEY, user);
    (c as any).set("tenant", { id: identity.tenant });
    return null;
  } catch (err) {
    if (!(err instanceof GatewayAuthError)) throw err;
    if (err.code === "NOT_CONFIGURED") console.error(`[auth] ${err.message}`);
    // The gateway is the only way in; there is nothing for a client to retry here
    return err.message;
  }
}
