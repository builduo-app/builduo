/**
 * OpenConnector integrations client for generated workers.
 *
 * Calls OC's v1 REST API directly using the project's scoped runtime token,
 * with per-user connection isolation via connectionName.
 *
 * Required env:
 *   - OPEN_CONNECTOR_URL — Base URL of the OpenConnector instance
 *   - OPEN_CONNECTOR_TOKEN — Project-scoped runtime bearer token
 *
 * Usage:
 *   import { createIntegrationsClient } from "@buildee/framework";
 *   const oomol = createIntegrationsClient(env, ctx.user.id);
 *   const threads = await oomol.gmail.search_threads({ query: "from:boss" });
 */

// ── Types ───────────────────────────────────────────────────────────

export interface IntegrationsEnv {
  OPEN_CONNECTOR_URL: string;
  OPEN_CONNECTOR_TOKEN: string;
}

export interface IntegrationsClient {
  [service: string]: {
    [action: string]: (input?: Record<string, unknown>) => Promise<unknown>;
  };
}

// ── Client Factory ──────────────────────────────────────────────────

/**
 * Create a Proxy-based client for calling OpenConnector actions.
 *
 * Each call resolves to `POST /v1/actions/{service}.{action}` with the
 * user's connectionName derived from their ID. The runtime token in env
 * authorizes which connections are accessible; the connectionName selects
 * whose credential to use for this specific request.
 *
 * @param env - Must include OPEN_CONNECTOR_URL and OPEN_CONNECTOR_TOKEN
 * @param userId - The authenticated user's Builduo ID (ctx.user.id)
 */
export function createIntegrationsClient(env: IntegrationsEnv, userId: string): IntegrationsClient {
  const baseUrl = env.OPEN_CONNECTOR_URL.replace(/\/$/, "");
  const token = env.OPEN_CONNECTOR_TOKEN;
  const connectionName = `u${userId.replace(/-/g, "")}`;

  return new Proxy({} as IntegrationsClient, {
    get(_, service: string) {
      return new Proxy(
        {},
        {
          get(_, action: string) {
            return async (input?: Record<string, unknown>) => {
              const actionId = `${service}.${action}`;
              const res = await fetch(
                `${baseUrl}/v1/actions/${encodeURIComponent(actionId)}`,
                {
                  method: "POST",
                  headers: {
                    "Content-Type": "application/json",
                    Authorization: `Bearer ${token}`,
                  },
                  body: JSON.stringify({ input: input ?? {}, connectionName }),
                },
              );

              if (!res.ok) {
                const err = (await res.json().catch(() => ({}))) as {
                  message?: string;
                  errorCode?: string;
                };
                throw new Error(
                  `Integration ${actionId} failed: ${res.status} — ${err.message || err.errorCode || "unknown error"}`,
                );
              }

              const envelope = (await res.json()) as { data: unknown };
              return envelope.data;
            };
          },
        },
      );
    },
  });
}
