export declare class ApiError extends Error {
  status: number;
  /** The envelope's `error`: VALIDATION_ERROR, UNAUTHORIZED, USAGE_LIMIT_REACHED, ... */
  code: string;
  details?: unknown;
}

export interface Client {
  /** One function per operation, by operationId. */
  operations: Record<string, (input?: Record<string, unknown>) => Promise<any>>;
  /** The document's OAuth flow (Builduo's authorize and token URLs), or null. */
  oauth: { authorizationUrl: string; tokenUrl: string; refreshUrl?: string; scopes: Record<string, string> } | null;
  /** The app's URL (`servers[0]`): the `resource` to sign in for. */
  appUrl: string;
  document: any;
}

export declare function createClient(
  openapiUrl: string,
  opts?: { token?: () => string | null | Promise<string | null>; fetch?: typeof fetch },
): Promise<Client>;
