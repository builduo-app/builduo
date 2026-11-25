/**
 * OpenConnector integrations client for generated workers (D29).
 *
 * An app's tools use the accounts its editors connected to the project in Builduo, whoever calls
 * the tool. Builduo sets three worker secrets: the OpenConnector URL, the project's runtime token
 * (scoped to exactly the project's connections) and the project's connection name. The framework
 * builds `ctx.oomol` from them for every call — MCP, API, cron and queue — so handler code never
 * constructs a client or chooses an account.
 *
 * Per-app-user accounts (6.5): the project's editors can mark a service so that each person who
 * uses the app links their own account for it. Builduo then sets a fourth secret,
 * OPEN_CONNECTOR_ACCOUNTS:
 *
 *   { "linkUrl": "https://builduo…/apps/<id>/me", "services": { "github": "user", "notion": "prefer_user" } }
 *
 *   - `user`: calls to that service act as the caller's own linked account. A caller who hasn't
 *     linked one (or a call with no caller) fails with `account_not_linked` and the link URL.
 *   - `prefer_user`: the caller's own account when linked, otherwise the project's.
 *   - Services not listed use the project's account, as before.
 *
 * A person's connection is named `<project connection>u<first 24 hex of sha256(pairwise id)>`, so
 * it can only be derived from the caller the gateway vouched for. Builduo adds it to the project's
 * runtime token when the person links it and removes it when they unlink, so revocation is
 * enforced by OpenConnector itself. Which account a call uses is decided per request in the
 * client's fetch, so `ctx.oomol.execute`, the `ctx.oomol.<service>.<action>()` sugar and
 * `ctx.oomol.proxy` all route the same way.
 *
 * Only when the app is connected to Builduo (BUILDUO_CONNECTED, see platform.ts); a self-hosted
 * app never calls OpenConnector on its own.
 *
 * Required env (all three, else ctx.oomol is undefined; without the token but with
 * OPEN_CONNECTOR_ACCOUNTS, ctx.oomol answers locally that the caller must link their account):
 *   - OPEN_CONNECTOR_URL — base URL of the OpenConnector instance
 *   - OPEN_CONNECTOR_TOKEN — the project's runtime token
 *   - OPEN_CONNECTOR_CONNECTION — the project's connection name (`p<project id>`)
 * Optional: OPEN_CONNECTOR_ACCOUNTS (above).
 */

import { ConnectorError, OpenConnector } from "@oomol-lab/connector";
import {
  ConnectionError,
  createConnections,
  type ConnectionErrorCode,
  type Connections,
  type ConnectionsBackend,
} from "./connections.js";

export interface IntegrationsEnv {
  OPEN_CONNECTOR_URL?: string;
  OPEN_CONNECTOR_TOKEN?: string;
  OPEN_CONNECTOR_CONNECTION?: string;
  OPEN_CONNECTOR_ACCOUNTS?: string;
}

export type IntegrationsClient = OpenConnector;

/** How a service picks its account: the caller's own (required or preferred). */
export type AccountMode = "user" | "prefer_user";

export interface AccountsConfig {
  /** Where a person links their own accounts (Builduo). */
  linkUrl: string;
  services: Record<string, AccountMode>;
}

/** The error code a call gets when it needs the caller's own account and there is none. */
export const ACCOUNT_NOT_LINKED = "account_not_linked";

/** The header the OpenConnector client names the connection in. */
const ALIAS_HEADER = "x-oo-connector-alias";

/** How long an isolate trusts "this person has (not) linked this service". */
export const LINK_CACHE_MS = 15_000;

/** OPEN_CONNECTOR_ACCOUNTS, or null when absent or malformed (then every service is the project's). */
export function parseAccountsConfig(raw: unknown): AccountsConfig | null {
  if (typeof raw !== "string" || !raw) return null;
  try {
    const value = JSON.parse(raw) as Partial<AccountsConfig>;
    if (!value || typeof value !== "object" || typeof value.linkUrl !== "string") return null;
    const services: Record<string, AccountMode> = Object.create(null);
    for (const [service, mode] of Object.entries(value.services ?? {})) {
      if (mode === "user" || mode === "prefer_user") services[service] = mode;
    }
    return { linkUrl: value.linkUrl, services };
  } catch {
    return null;
  }
}

/** The connection name of one person's own account in this project (Builduo derives the same). */
export async function userConnectionName(projectConnection: string, userId: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(userId));
  const hex = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
  return `${projectConnection}u${hex.slice(0, 24)}`;
}

/** The service a runtime request is for: `/v1/actions/<service>.<action>` or `/v1/proxy/<service>`. */
function serviceOf(url: URL): string | null {
  const action = url.pathname.match(/\/v1\/actions\/([^/]+)$/);
  if (action) {
    const id = decodeURIComponent(action[1]);
    const dot = id.indexOf(".");
    return dot > 0 ? id.slice(0, dot) : null;
  }
  const proxy = url.pathname.match(/\/v1\/proxy\/([^/]+)$/);
  return proxy ? decodeURIComponent(proxy[1]) : null;
}

// isolate-wide: `${alias}\n${service}` → { linked, until }
const linkCache = new Map<string, { linked: boolean; until: number }>();

/** Test hook: forget cached link checks. */
export function clearLinkCache(): void {
  linkCache.clear();
}

function notLinked(service: string, config: AccountsConfig, signedIn: boolean): Response {
  const message = signedIn
    ? `This tool acts as your own ${service} account, and you haven't linked one. Link it at ${config.linkUrl}, then try again.`
    : `This tool acts as the caller's own ${service} account, and this run has no caller (a cron or queue job).`;
  return Response.json({ error: { code: ACCOUNT_NOT_LINKED, message, linkUrl: config.linkUrl, service } }, { status: 403 });
}

/** The project's integrations client, or undefined when the project has no connected accounts. */
export function createIntegrationsClient(
  env: IntegrationsEnv,
  caller?: { id?: string } | null,
): IntegrationsClient | undefined {
  const { OPEN_CONNECTOR_URL: baseUrl, OPEN_CONNECTOR_TOKEN: runtimeToken, OPEN_CONNECTOR_CONNECTION: connectionName } = env;
  const accounts = parseAccountsConfig(env.OPEN_CONNECTOR_ACCOUNTS);
  const callerId = typeof caller?.id === "string" && caller.id ? caller.id : null;
  if (!baseUrl || !connectionName) return undefined;
  if (!runtimeToken) {
    if (!accounts || Object.keys(accounts.services).length === 0) return undefined;
    // Services set to each user's own account, and nobody has linked one yet (no token exists):
    // answer here, without calling OpenConnector, so the tool still gets the link message
    return new OpenConnector({
      baseUrl,
      connectionName,
      maxRetries: 0,
      fetch: async (input) => {
        const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
        const service = serviceOf(url);
        if (service && accounts.services[service] === "user") return notLinked(service, accounts, !!callerId);
        return Response.json(
          { error: { code: "no_connection", message: `The project has no connected account${service ? ` for ${service}` : ""}.` } },
          { status: 403 },
        );
      },
    });
  }

  // Late-bound fetch: the library otherwise keeps the global it saw at import time
  const plain: typeof fetch = (input, init) => fetch(input, init);
  if (!accounts || Object.keys(accounts.services).length === 0) {
    return new OpenConnector({ baseUrl, runtimeToken, connectionName, fetch: plain });
  }

  /** Whether `alias` has a connection for `service` the token can see (cached briefly). */
  const isLinked = async (alias: string, service: string): Promise<boolean> => {
    const key = `${alias}\n${service}`;
    const hit = linkCache.get(key);
    if (hit && hit.until > Date.now()) return hit.linked;
    const res = await fetch(`${baseUrl.replace(/\/+$/, "")}/v1/apps/services/${encodeURIComponent(service)}`, {
      headers: { authorization: `Bearer ${runtimeToken}`, accept: "application/json", [ALIAS_HEADER]: alias },
    });
    if (!res.ok) {
      // Unknown to the token (never linked, or unlinked and removed from its policy)
      if (res.status === 403 || res.status === 404) return false;
      throw new Error(`OpenConnector answered ${res.status} while checking linked accounts`);
    }
    const body = (await res.json().catch(() => null)) as { data?: Array<{ alias?: string | null }> } | Array<{ alias?: string | null }> | null;
    const list = Array.isArray(body) ? body : Array.isArray(body?.data) ? body.data : [];
    const linked = list.some((c) => c?.alias === alias);
    linkCache.set(key, { linked, until: Date.now() + LINK_CACHE_MS });
    return linked;
  };

  const routed: typeof fetch = async (input, init) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    const service = serviceOf(url);
    const mode = service ? accounts.services[service] : undefined;
    const headers = new Headers(init?.headers);
    // Only calls on the project's default connection are routed; an explicit other name stands
    if (!service || !mode || headers.get(ALIAS_HEADER) !== connectionName) return fetch(input, init);

    if (!callerId) {
      if (mode === "user") return notLinked(service, accounts, false);
      return fetch(input, init);
    }
    const own = await userConnectionName(connectionName, callerId);
    if (await isLinked(own, service)) {
      headers.set(ALIAS_HEADER, own);
      return fetch(input, { ...init, headers });
    }
    if (mode === "user") return notLinked(service, accounts, true);
    return fetch(input, init);
  };

  return new OpenConnector({ baseUrl, runtimeToken, connectionName, fetch: routed });
}

// ── ctx.connections over OpenConnector (D36) ─────────────────────────────────────────────────

/** OpenConnector error codes → the broker-neutral ConnectionError codes. */
const CODE_MAP: Record<string, ConnectionErrorCode> = {
  [ACCOUNT_NOT_LINKED]: "account_not_linked",
  no_connection: "not_connected",
  connection_not_found: "not_connected",
  connected_account_not_found: "not_connected",
  app_not_found: "not_connected",
  app_not_ready: "not_connected",
  unknown_service: "not_connected",
  action_not_allowed: "not_connected",
  unauthorized: "not_connected",
  credential_expired: "reconnect_needed",
  oauth_token_expired: "reconnect_needed",
  oauth_refresh_unavailable: "reconnect_needed",
  authorization_failed: "reconnect_needed",
  scope_missing: "reconnect_needed",
  rate_limited: "rate_limited",
  invalid_input: "invalid_request",
  invalid_request_payload: "invalid_request",
  proxy_not_supported: "invalid_request",
};

/**
 * The OpenConnector implementation of the connections seam: each request goes through the
 * runtime's passthrough proxy (`POST /v1/proxy/<service>`) with the provider's own API path, so
 * tool code never depends on OpenConnector's action catalog. Account routing (the project's
 * account or the caller's own, 6.5) happens in the client's fetch, as for `ctx.oomol`.
 */
export function openConnectorBackend(client: IntegrationsClient, options: { linkUrl?: string } = {}): ConnectionsBackend {
  return {
    async request(service, req) {
      const query: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(req.query ?? {})) if (value !== undefined) query[key] = value;
      try {
        const res = await client.proxy<unknown>(service as never, {
          endpoint: req.path,
          method: req.method ?? "GET",
          ...(Object.keys(query).length ? { query } : {}),
          ...(req.headers ? { headers: req.headers } : {}),
          ...(req.body !== undefined ? { body: req.body } : {}),
        });
        return {
          status: res.status,
          ok: res.status >= 200 && res.status < 300,
          headers: res.headers ?? {},
          data: res.data,
          ...(res.bodyEncoding === "base64" ? { binary: true } : {}),
        };
      } catch (err) {
        if (!(err instanceof ConnectorError)) {
          throw new ConnectionError(`${service} could not be reached.`, { code: "unavailable", service });
        }
        const code = CODE_MAP[err.code] ?? "unavailable";
        throw new ConnectionError(err.message, {
          code,
          service,
          status: err.status || 502,
          ...(code === "account_not_linked" && options.linkUrl ? { linkUrl: options.linkUrl } : {}),
        });
      }
    },
  };
}

/** ctx.connections from the worker's OpenConnector secrets, or undefined (same rule as ctx.oomol). */
export function createConnectionsFromEnv(env: IntegrationsEnv, caller?: { id?: string } | null): Connections | undefined {
  const client = createIntegrationsClient(env, caller);
  if (!client) return undefined;
  const linkUrl = parseAccountsConfig(env.OPEN_CONNECTOR_ACCOUNTS)?.linkUrl;
  return createConnections(openConnectorBackend(client, linkUrl ? { linkUrl } : {}));
}
