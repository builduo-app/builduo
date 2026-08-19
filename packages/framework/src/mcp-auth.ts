import type { MiddlewareHandler, Context } from "hono";
import type { AuthSession } from "./auth.js";

// ── Types ───────────────────────────────────────────────────────────

/**
 * Function that validates a Bearer token and returns a session.
 * Provided by the application (e.g. wrapping better-auth's getSession).
 */
export type McpSessionValidator = (
  env: CloudflareBindings,
  headers: Headers,
) => Promise<AuthSession | null>;

/** OAuth 2.0 Protected Resource Metadata (RFC 9728) */
interface ProtectedResourceMetadata {
  resource: string;
  authorization_servers: string[];
  bearer_methods_supported: string[];
  scopes_supported: string[];
  resource_name?: string;
}

/** OAuth 2.0 Authorization Server Metadata (RFC 8414) */
interface AuthorizationServerMetadata {
  issuer: string;
  authorization_endpoint: string;
  token_endpoint: string;
  scopes_supported: string[];
  response_types_supported: string[];
  grant_types_supported: string[];
  token_endpoint_auth_methods_supported: string[];
  code_challenge_methods_supported: string[];
}

// ── Metadata Builders ───────────────────────────────────────────────

/**
 * Build the Protected Resource Metadata document.
 * MCP clients discover the authorization server from this.
 */
export function buildProtectedResourceMetadata(
  baseUrl: string,
): ProtectedResourceMetadata {
  return {
    resource: baseUrl,
    authorization_servers: [baseUrl],
    bearer_methods_supported: ["header"],
    scopes_supported: ["mcp:tools"],
  };
}

/**
 * Build the Authorization Server Metadata document.
 * Points MCP clients to better-auth's OAuth endpoints.
 */
export function buildAuthServerMetadata(
  baseUrl: string,
): AuthorizationServerMetadata {
  return {
    issuer: baseUrl,
    authorization_endpoint: `${baseUrl}/api/auth/sign-in/social`,
    token_endpoint: `${baseUrl}/api/auth/token`,
    scopes_supported: ["mcp:tools"],
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code"],
    token_endpoint_auth_methods_supported: ["none"],
    code_challenge_methods_supported: ["S256"],
    // ponytail: registration_endpoint intentionally omitted — DCR is
    // deprecated in MCP 2026-07-28 in favor of Client ID Metadata Documents.
  };
}

// ── Well-Known Endpoint Handlers ────────────────────────────────────

/**
 * Hono handler for /.well-known/oauth-protected-resource
 * Required by MCP spec (RFC 9728) so clients can discover the auth server.
 */
export function protectedResourceHandler(): (c: Context) => Response {
  return (c: Context) => {
    const baseUrl = new URL(c.req.url).origin;
    return c.json(buildProtectedResourceMetadata(baseUrl));
  };
}

/**
 * Hono handler for /.well-known/oauth-authorization-server
 * Required by MCP spec (RFC 8414) so clients know where to authorize.
 */
export function authServerMetadataHandler(): (c: Context) => Response {
  return (c: Context) => {
    const baseUrl = new URL(c.req.url).origin;
    return c.json(buildAuthServerMetadata(baseUrl));
  };
}

// ── Bearer Token Middleware ─────────────────────────────────────────

/**
 * Hono middleware that validates Bearer tokens on the MCP endpoint.
 *
 * Accepts a `McpSessionValidator` function so the framework stays
 * decoupled from any specific auth library. The application provides
 * the validator (e.g. wrapping better-auth's `getSession`).
 *
 * Flow:
 * 1. Extract `Authorization: Bearer <token>` from the request
 * 2. Validate the token via the provided session validator
 * 3. If valid, set the user on the Hono context and continue
 * 4. If missing/invalid, return 401 with WWW-Authenticate header
 *    pointing to the Protected Resource Metadata URL (per MCP spec)
 */
export function mcpBearerAuth(sessionValidator: McpSessionValidator): MiddlewareHandler {
  return async (c, next) => {
    const authHeader = c.req.header("Authorization");
    const resourceMetadataUrl = `${new URL(c.req.url).origin}/.well-known/oauth-protected-resource`;

    if (!authHeader?.startsWith("Bearer ")) {
      c.header(
        "WWW-Authenticate",
        `Bearer resource_metadata="${resourceMetadataUrl}"`,
      );
      return c.json(
        { error: "invalid_token", error_description: "Authorization required" },
        401,
      );
    }

    // Validate the Bearer token via the provided session validator
    const env = c.env as CloudflareBindings;
    const session = await sessionValidator(env, c.req.raw.headers);

    if (!session?.user) {
      c.header(
        "WWW-Authenticate",
        `Bearer resource_metadata="${resourceMetadataUrl}"`,
      );
      return c.json(
        {
          error: "invalid_token",
          error_description: "The access token is invalid or expired",
        },
        401,
      );
    }

    // Attach user to Hono context for downstream handlers
    c.set("authUser", session.user);
    await next();
  };
}
