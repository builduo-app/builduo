import type { MiddlewareHandler } from "hono";
import { AuthMiddleware } from "./auth.js";

// ── Permission Validation ────────────────────────────────────────────

/** Matches a valid `module:action` permission string (lowercase alphanumeric + hyphens) */
export const PERMISSION_PATTERN = /^[a-z0-9-]+:[a-z0-9-]+$/;

/** Matches a wildcard permission string like `module:*` */
export const WILDCARD_PERMISSION_PATTERN = /^[a-z0-9-]+:\*$/;

/**
 * Returns `true` if the given string is a valid permission in
 * `module:action` or `module:*` format.
 */
export function isValidPermission(permission: string): boolean {
  return (
    PERMISSION_PATTERN.test(permission) ||
    WILDCARD_PERMISSION_PATTERN.test(permission)
  );
}

// ── Permission Matching ─────────────────────────────────────────────

/**
 * Checks whether the `granted` permission set satisfies the `required`
 * permission via exact match or module-level wildcard match.
 */
export function hasPermission(granted: string[], required: string): boolean {
  const requiredModule = required.split(":")[0];
  return granted.some(
    (p) => p === required || p === `${requiredModule}:*`,
  );
}

// ── PermissionResolver Interface ────────────────────────────────────

/**
 * Pluggable interface for resolving a user's granted permissions.
 * Applications provide implementations backed by a database, config, or
 * external service.
 *
 * The optional `db` parameter is provided by the framework's AppBuilder
 * with the current per-request database client.
 */
export interface PermissionResolver {
  resolvePermissions(userId: string, db?: any): Promise<string[]>;
}

// ── Static (In-Memory) Resolver ─────────────────────────────────────

/**
 * A simple in-memory `PermissionResolver` backed by a `Map`.
 * Useful for testing and static configuration.
 */
export class StaticPermissionResolver implements PermissionResolver {
  constructor(private permissions: Map<string, string[]>) {}

  async resolvePermissions(userId: string): Promise<string[]> {
    return this.permissions.get(userId) ?? [];
  }
}


// ── RBAC Middleware ─────────────────────────────────────────────────

/**
 * Hono middleware that enforces permission checks after authentication.
 * Uses a `PermissionResolver` to look up the authenticated user's granted
 * permissions and compares them against the required permission for the route.
 */
export class RbacMiddleware {
  constructor(private resolver: PermissionResolver) {}

  /**
   * Returns a `MiddlewareHandler` scoped to the given permission string.
   * The returned middleware:
   * 1. Extracts the AuthUser from the Hono context
   * 2. Returns 401 if no user is present
   * 3. For JWKS-authenticated users: uses permissions from the JWT claims
   * 4. For session-authenticated users: resolves permissions via the injected resolver
   * 5. Returns 403 if the user lacks the required permission
   * 6. Calls `next()` if the permission check passes
   */
  forPermission(permission: string): MiddlewareHandler {
    const resolver = this.resolver;
    return async (c, next) => {
      const user = AuthMiddleware.getUserFromContext(c);
      if (!user) {
        return c.json(
          { error: "UNAUTHORIZED", message: "Authentication required" },
          401,
        );
      }

      // For JWKS-authenticated requests (from Builduo), use permissions
      // carried in the JWT claims rather than querying the child app's DB.
      // A wildcard "*" grants full access (used by Builduo platform calls).
      let granted: string[];
      if (user.authSource === "jwks" && user.jwksPermissions) {
        if (user.jwksPermissions.includes("*")) {
          return next();
        }
        granted = user.jwksPermissions;
      } else {
        granted = await resolver.resolvePermissions(user.id);
      }

      if (!hasPermission(granted, permission)) {
        return c.json(
          { error: "FORBIDDEN", message: "Insufficient permissions" },
          403,
        );
      }

      await next();
    };
  }
}
