import type { MiddlewareHandler, Context } from "hono";
import { AuthMiddleware } from "./auth.js";

// ── Data Scope ──────────────────────────────────────────────────────

/** Resource-level data scope: controls which records a user can access */
export type DataScope = "all" | "own";

/** A permission paired with its effective data scope */
export interface ResolvedPermission {
  action: string;
  dataScope: DataScope;
}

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

/**
 * Resolves the effective data scope for a required permission from a set
 * of granted permissions with scopes. The most permissive scope wins
 * (i.e. if any matching grant has 'all', the result is 'all').
 */
export function resolveDataScope(
  granted: ResolvedPermission[],
  required: string,
): DataScope {
  const requiredModule = required.split(":")[0];
  let scope: DataScope = "own";
  for (const p of granted) {
    if (p.action === required || p.action === `${requiredModule}:*`) {
      if (p.dataScope === "all") return "all";
    }
  }
  return scope;
}

// ── PermissionResolver Interface ────────────────────────────────────

/**
 * Pluggable interface for resolving a user's granted permissions.
 * Applications provide implementations backed by a database, config, or
 * external service.
 *
 * The optional `db` parameter is provided by the framework's AppBuilder
 * with the current per-request database client.
 *
 * Implementors may optionally provide `resolvePermissionsWithScope` to
 * support resource-level data scoping. If not provided, all permissions
 * default to data scope 'all' (backwards-compatible).
 */
export interface PermissionResolver {
  resolvePermissions(userId: string, db?: any): Promise<string[]>;
  resolvePermissionsWithScope?(userId: string, db?: any): Promise<ResolvedPermission[]>;
}

// ── Static (In-Memory) Resolver ─────────────────────────────────────

/**
 * A simple in-memory `PermissionResolver` backed by a `Map`.
 * Useful for testing and static configuration.
 */
export class StaticPermissionResolver implements PermissionResolver {
  private scopedPermissions?: Map<string, ResolvedPermission[]>;

  constructor(
    private permissions: Map<string, string[]>,
    scopedPermissions?: Map<string, ResolvedPermission[]>,
  ) {
    this.scopedPermissions = scopedPermissions;
  }

  async resolvePermissions(userId: string): Promise<string[]> {
    return this.permissions.get(userId) ?? [];
  }

  async resolvePermissionsWithScope(userId: string): Promise<ResolvedPermission[]> {
    if (this.scopedPermissions) {
      return this.scopedPermissions.get(userId) ?? [];
    }
    // Fallback: wrap flat permissions as 'all' scope
    return (this.permissions.get(userId) ?? []).map((action) => ({ action, dataScope: "all" }));
  }
}

// ── Hono Context Key ────────────────────────────────────────────────

const DATA_SCOPE_KEY = "dataScope";

// ── RBAC Middleware ─────────────────────────────────────────────────

/**
 * Hono middleware that enforces permission checks after authentication.
 * Uses a `PermissionResolver` to look up the authenticated user's granted
 * permissions and compares them against the required permission for the route.
 *
 * When scope-aware resolution is available, the middleware also sets the
 * effective `DataScope` on the Hono context for downstream handlers.
 */
export class RbacMiddleware {
  constructor(private resolver: PermissionResolver) {}

  /**
   * Retrieve the effective data scope set by the RBAC middleware.
   * Returns 'all' if no scope was explicitly set (e.g. JWKS wildcard).
   */
  static getDataScope(c: Context): DataScope {
    return c.get(DATA_SCOPE_KEY) ?? "all";
  }

  /**
   * Returns a `MiddlewareHandler` scoped to the given permission string.
   * The returned middleware:
   * 1. Extracts the AuthUser from the Hono context
   * 2. Returns 401 if no user is present
   * 3. For JWKS-authenticated users: uses permissions from the JWT claims
   * 4. For session-authenticated users: resolves permissions via the injected resolver
   * 5. Returns 403 if the user lacks the required permission
   * 6. Sets the effective DataScope on the Hono context
   * 7. Calls `next()` if the permission check passes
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
      if (user.authSource === "jwks" && user.jwksPermissions) {
        if (user.jwksPermissions.includes("*")) {
          c.set(DATA_SCOPE_KEY, "all");
          return next();
        }
        const granted = user.jwksPermissions;
        if (!hasPermission(granted, permission)) {
          return c.json(
            { error: "FORBIDDEN", message: "Insufficient permissions" },
            403,
          );
        }
        // ponytail: JWKS tokens don't carry scope yet — default to 'all'
        c.set(DATA_SCOPE_KEY, "all");
        return next();
      }

      // Use scope-aware resolution when available
      if (resolver.resolvePermissionsWithScope) {
        const db = (c as any).get("db") ?? undefined;
        const granted = await resolver.resolvePermissionsWithScope(user.id, db);
        const actions = granted.map((p) => p.action);
        if (!hasPermission(actions, permission)) {
          return c.json(
            { error: "FORBIDDEN", message: "Insufficient permissions" },
            403,
          );
        }
        c.set(DATA_SCOPE_KEY, resolveDataScope(granted, permission));
        return next();
      }

      // Fallback: flat permission check, scope defaults to 'all'
      const db = (c as any).get("db") ?? undefined;
      const granted = await resolver.resolvePermissions(user.id, db);
      if (!hasPermission(granted, permission)) {
        return c.json(
          { error: "FORBIDDEN", message: "Insufficient permissions" },
          403,
        );
      }
      c.set(DATA_SCOPE_KEY, "all");
      await next();
    };
  }
}
