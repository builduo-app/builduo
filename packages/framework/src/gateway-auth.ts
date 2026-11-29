/**
 * Gateway authentication on the app side (D8, contract §6).
 *
 * Every request to an app's MCP endpoint comes through the Builduo gateway, which verifies the
 * caller's OAuth token, removes anything the client could forge and adds identity headers signed
 * with the app's secret. The app never sees a token: it checks the signature and trusts the
 * headers. Header names, the signed string and the HMAC live in gateway-contract.ts, shared with
 * the gateway.
 */
import {
  GatewaySignatureError,
  verifyGatewayHeaders,
  type GatewayIdentity,
} from "./gateway-contract.js";

export {
  GATEWAY_HEADERS,
  BUILDUO_PRINCIPAL,
  SIGNATURE_WINDOW_SECONDS,
  gatewaySignedString,
  signGatewayHeaders,
} from "./gateway-contract.js";
export type { GatewayIdentity } from "./gateway-contract.js";

/** Kept as the framework's name for signature failures. */
export { GatewaySignatureError as GatewayAuthError };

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
 * Verify the gateway's signature on `request` and return the caller. Throws GatewayAuthError.
 * Accepts only a person unless `principal` names the one non-person caller allowed (Builduo's
 * admin channel passes BUILDUO_PRINCIPAL).
 */
export function verifyGatewayRequest(
  request: Request,
  secrets: string[],
  now: number = Date.now(),
  principal?: string,
): Promise<GatewayIdentity> {
  return verifyGatewayHeaders(
    request.headers,
    { method: request.method, path: new URL(request.url).pathname },
    secrets,
    now,
    principal,
  );
}
