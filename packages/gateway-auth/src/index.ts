/**
 * Verify the Builduo gateway's signed identity headers in a bring-your-own MCP server (3.5).
 *
 * The gateway handles OAuth with Claude/ChatGPT, strips anything a client could forge and adds
 * `X-Builduo-User-*` headers signed with your app's secret (BUILDUO_GATEWAY_SECRET, set by
 * Builduo on deploy). Check the signature before trusting them:
 *
 *   import { verifyBuilduoRequest } from "@builduo/gateway-auth";
 *
 *   export default {
 *     async fetch(request, env) {
 *       const user = await verifyBuilduoRequest(request, env);   // throws GatewayAuthError
 *       // user.id is stable per person in this app; user.email, user.name, user.tenant
 *     },
 *   };
 *
 * No dependencies; Web Crypto only (Workers, Node 20+, Deno, Bun).
 */
import { GatewaySignatureError, verifyGatewayHeaders, type GatewayIdentity } from "./contract.js";

export { GATEWAY_HEADERS, GATEWAY_HEADER_PREFIX, SIGNATURE_WINDOW_SECONDS, signGatewayHeaders } from "./contract.js";
export type { GatewayIdentity } from "./contract.js";
export { GatewaySignatureError as GatewayAuthError };

/** The secrets to accept: BUILDUO_GATEWAY_SECRET and, during a rotation, the previous one. */
export function gatewaySecrets(env: Record<string, unknown> | undefined): string[] {
  const out: string[] = [];
  for (const name of ["BUILDUO_GATEWAY_SECRET", "BUILDUO_GATEWAY_SECRET_PREVIOUS"]) {
    const value = env?.[name];
    if (typeof value === "string" && value.length >= 32) out.push(value);
  }
  return out;
}

/**
 * The caller of `request`, as the gateway vouches for them. `secretsOrEnv` is your worker's env
 * (or a list of secrets). Throws GatewayAuthError (code MISSING, MALFORMED, STALE, BAD_SIGNATURE or
 * NOT_CONFIGURED) when the request didn't come through the gateway: answer 401.
 */
export function verifyBuilduoRequest(
  request: Request,
  secretsOrEnv: string[] | Record<string, unknown>,
  now: number = Date.now(),
): Promise<GatewayIdentity> {
  const secrets = Array.isArray(secretsOrEnv) ? secretsOrEnv : gatewaySecrets(secretsOrEnv);
  return verifyGatewayHeaders(request.headers, { method: request.method, path: new URL(request.url).pathname }, secrets, now);
}

/**
 * Wrap a fetch handler: requests without a valid gateway signature get a 401; the rest reach
 * `handler` with the caller.
 */
export function withBuilduoIdentity<Env extends Record<string, unknown>>(
  handler: (request: Request, env: Env, user: GatewayIdentity, ctx?: unknown) => Response | Promise<Response>,
) {
  return async (request: Request, env: Env, ctx?: unknown): Promise<Response> => {
    let user: GatewayIdentity;
    try {
      user = await verifyBuilduoRequest(request, env);
    } catch (err) {
      if (!(err instanceof GatewaySignatureError)) throw err;
      return Response.json({ error: "unauthorized", error_description: err.message }, { status: 401 });
    }
    return handler(request, env, user, ctx);
  };
}
