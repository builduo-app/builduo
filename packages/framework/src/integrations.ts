/**
 * OpenConnector integrations client for generated workers.
 *
 * Uses `OpenConnector` from `@oomol-lab/connector` — the self-hosted runtime
 * client — scoped to the authenticated user's connectionName so each user's
 * request uses their own linked account.
 *
 * Required env:
 *   - OPEN_CONNECTOR_URL   — Base URL of the OpenConnector instance
 *   - OPEN_CONNECTOR_TOKEN — Project-scoped runtime bearer token
 *
 * Usage:
 *   import { createIntegrationsClient } from "@buildee/framework";
 *   const oomol = createIntegrationsClient(env, ctx.user.id);
 *   const threads = await oomol.gmail.search_threads({ query: "from:boss" });
 */

import { OpenConnector } from "@oomol-lab/connector";

// ── Types ───────────────────────────────────────────────────────────

export interface IntegrationsEnv {
  OPEN_CONNECTOR_URL: string;
  OPEN_CONNECTOR_TOKEN: string;
}

export type IntegrationsClient = OpenConnector;

// ── Client Factory ──────────────────────────────────────────────────

/**
 * Create a scoped OpenConnector client for the given user.
 *
 * The runtime token authorizes which connections are accessible; the
 * connectionName (derived from userId) selects whose credential to use
 * for each request — ensuring multi-tenant isolation.
 *
 * @param env    - Must include OPEN_CONNECTOR_URL and OPEN_CONNECTOR_TOKEN
 * @param userId - The authenticated user's Builduo ID (ctx.user.id)
 */
export function createIntegrationsClient(
  env: IntegrationsEnv,
  userId: string,
): IntegrationsClient {
  return new OpenConnector({
    baseUrl: env.OPEN_CONNECTOR_URL,
    runtimeToken: env.OPEN_CONNECTOR_TOKEN,
    // Derive per-user connectionName so every call uses the right credential.
    // Must match OpenConnectorService.connectionName(userId) on the Builduo side.
    connectionName: `u${userId.replace(/-/g, "")}`,
  });
}
