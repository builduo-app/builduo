/**
 * `ctx.connections`: a tool calls a connected service's own HTTP API through an account someone
 * connected, without holding its credentials (D29, D36).
 *
 *   const repos = await ctx.connections!.service("github").get("/user/repos", { per_page: 50 });
 *   await ctx.connections!.request("slack", { method: "POST", path: "/chat.postMessage", body });
 *
 * Paths are the provider's own API paths (GitHub's, Slack's, Notion's), resolved against the
 * provider's base URL by whoever holds the credential. That keeps tool code independent of the
 * credential broker: Builduo runs OpenConnector today and will run its own broker later, and a
 * self-hosted app can plug in any backend (`BuildeePlatform.connections`). Which account a call
 * uses (the project's, or the caller's own) is decided by the backend, never by tool code.
 *
 * `ctx.oomol` (the OpenConnector client with its action catalog) stays available for apps that
 * use it, but new code should use `ctx.connections`.
 */

export type ConnectionMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

export interface ConnectionRequest {
  method?: ConnectionMethod;
  /** The provider's API path, starting with "/" (e.g. "/user/repos"). Never a full URL. */
  path: string;
  query?: Record<string, string | number | boolean | undefined>;
  headers?: Record<string, string>;
  /** JSON body for POST, PUT and PATCH. */
  body?: unknown;
}

export interface ConnectionResponse<T = unknown> {
  /** The provider's HTTP status. Non-2xx answers are returned, not thrown (only broker failures throw). */
  status: number;
  ok: boolean;
  headers: Record<string, string>;
  /** Parsed JSON or text; base64 when `binary` is true. */
  data: T;
  binary?: boolean;
}

export type ConnectionErrorCode =
  /** The service needs the caller's own account and they haven't linked one (see `linkUrl`). */
  | "account_not_linked"
  /** No account is connected for this service (or none this app may use). */
  | "not_connected"
  /** The connected account's credential expired or was revoked: someone must reconnect it. */
  | "reconnect_needed"
  /** The provider or the broker is rate-limiting. */
  | "rate_limited"
  /** The request itself is invalid (bad path, method or body). */
  | "invalid_request"
  /** The provider or the broker failed or timed out. */
  | "unavailable";

export class ConnectionError extends Error {
  readonly code: ConnectionErrorCode;
  readonly service: string;
  readonly status: number;
  /** Where the caller links their own account (code `account_not_linked`). */
  readonly linkUrl?: string;

  constructor(
    message: string,
    init: { code: ConnectionErrorCode; service: string; status?: number; linkUrl?: string },
  ) {
    super(message);
    this.name = "ConnectionError";
    this.code = init.code;
    this.service = init.service;
    this.status = init.status ?? 502;
    if (init.linkUrl) this.linkUrl = init.linkUrl;
  }
}

/**
 * The seam a credential broker implements: send one request to a service's API through the
 * account that applies to this call. Throws ConnectionError for broker-side failures; returns the
 * provider's answer (any status) otherwise.
 */
export interface ConnectionsBackend {
  request(service: string, req: ConnectionRequest): Promise<ConnectionResponse>;
}

export interface ServiceConnection {
  request<T = unknown>(req: ConnectionRequest): Promise<ConnectionResponse<T>>;
  get<T = unknown>(path: string, query?: ConnectionRequest["query"]): Promise<ConnectionResponse<T>>;
  post<T = unknown>(path: string, body?: unknown): Promise<ConnectionResponse<T>>;
  put<T = unknown>(path: string, body?: unknown): Promise<ConnectionResponse<T>>;
  patch<T = unknown>(path: string, body?: unknown): Promise<ConnectionResponse<T>>;
  delete<T = unknown>(path: string, query?: ConnectionRequest["query"]): Promise<ConnectionResponse<T>>;
}

export interface Connections {
  request<T = unknown>(service: string, req: ConnectionRequest): Promise<ConnectionResponse<T>>;
  service(name: string): ServiceConnection;
}

const SERVICE_NAME = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const METHODS = new Set<ConnectionMethod>(["GET", "POST", "PUT", "PATCH", "DELETE"]);

function checked(service: string, req: ConnectionRequest): ConnectionRequest {
  if (typeof service !== "string" || !SERVICE_NAME.test(service)) {
    throw new ConnectionError(`"${String(service)}" is not a service name (lowercase, like "github").`, {
      code: "invalid_request",
      service: String(service),
      status: 400,
    });
  }
  const method = req.method ?? "GET";
  if (!METHODS.has(method)) {
    throw new ConnectionError(`Method ${String(method)} isn't supported.`, { code: "invalid_request", service, status: 400 });
  }
  if (typeof req.path !== "string" || !req.path.startsWith("/") || req.path.startsWith("//")) {
    throw new ConnectionError(
      `Paths are the provider's API path starting with "/" (got ${JSON.stringify(req.path)}), never a full URL.`,
      { code: "invalid_request", service, status: 400 },
    );
  }
  return { ...req, method };
}

/** ctx.connections over a backend: argument checks and the per-service shorthands. */
export function createConnections(backend: ConnectionsBackend): Connections {
  const request = async <T>(service: string, req: ConnectionRequest) =>
    (await backend.request(service, checked(service, req))) as ConnectionResponse<T>;
  return {
    request,
    service(name: string): ServiceConnection {
      return {
        request: (req) => request(name, req),
        get: (path, query) => request(name, { method: "GET", path, query }),
        post: (path, body) => request(name, { method: "POST", path, body }),
        put: (path, body) => request(name, { method: "PUT", path, body }),
        patch: (path, body) => request(name, { method: "PATCH", path, body }),
        delete: (path, query) => request(name, { method: "DELETE", path, query }),
      };
    },
  };
}
