/**
 * OpenConnector integrations client for generated workers.
 *
 * Uses `OpenConnector` from `@oomol-lab/connector` — the self-hosted runtime
 * client — scoped to the authenticated user's connectionName AND their own
 * per-user runtime token, so each request can only reach that user's linked
 * accounts. The token is provisioned per-user by Builduo and injected at a
 * single framework choke point as `ctx.oomol` (see context.ts / app-builder.ts);
 * handler code never constructs this client and never passes a userId.
 *
 * Required env:
 *   - OPEN_CONNECTOR_URL — Base URL of the OpenConnector instance
 *
 * The runtime token is NOT read from env — it is passed in per request from
 * the `oc_tokens` row keyed by the session/JWKS-verified user.
 */

import { OpenConnector } from "@oomol-lab/connector";

// ── Types ───────────────────────────────────────────────────────────

export interface IntegrationsEnv {
  OPEN_CONNECTOR_URL: string;
}

export type IntegrationsClient = OpenConnector;

// ── Client Factory ──────────────────────────────────────────────────

/**
 * Create a scoped OpenConnector client for the given user.
 *
 * The per-user runtime token authorizes which connections are accessible; the
 * connectionName (derived from userId) selects whose credential to use for each
 * request — ensuring multi-tenant isolation. Both are bound to the same
 * session-verified user, so handler code cannot forge another user's identity.
 *
 * @param env    - Must include OPEN_CONNECTOR_URL
 * @param userId - The authenticated user's Builduo ID (ctx.user.id)
 * @param token  - The user's per-user OpenConnector runtime token
 */
export function createIntegrationsClient(
  env: IntegrationsEnv,
  userId: string,
  token: string,
): IntegrationsClient {
  return new OpenConnector({
    baseUrl: env.OPEN_CONNECTOR_URL,
    runtimeToken: token,
    // Derive per-user connectionName so every call uses the right credential.
    // Must match OpenConnectorService.connectionName(userId) on the Builduo side.
    connectionName: `u${userId.replace(/-/g, "")}`,
  });
}
