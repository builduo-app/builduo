import type { PermissionResolver, ResolvedPermission, DataScope } from "@buildee/framework";
import type { DrizzleClient } from "@buildee/framework";
import { eq } from "drizzle-orm";
import { userRoles, rolePermissions, permissions } from "./schemas/db.js";

export class DrizzlePermissionResolver implements PermissionResolver {
  constructor(private db: DrizzleClient) {}

  async resolvePermissions(userId: string): Promise<string[]> {
    const rows = await this.db
      .selectDistinct({ action: permissions.action })
      .from(userRoles)
      .innerJoin(rolePermissions, eq(userRoles.roleId, rolePermissions.roleId))
      .innerJoin(permissions, eq(rolePermissions.permissionId, permissions.id))
      .where(eq(userRoles.userId, userId));

    return rows.map((r) => r.action);
  }

  async resolvePermissionsWithScope(userId: string): Promise<ResolvedPermission[]> {
    const rows = await this.db
      .selectDistinct({
        action: permissions.action,
        dataScope: rolePermissions.dataScope,
      })
      .from(userRoles)
      .innerJoin(rolePermissions, eq(userRoles.roleId, rolePermissions.roleId))
      .innerJoin(permissions, eq(rolePermissions.permissionId, permissions.id))
      .where(eq(userRoles.userId, userId));

    // ponytail: multiple roles may grant the same permission with different scopes.
    // Most-permissive wins per action — 'all' beats 'own'.
    const scopeMap = new Map<string, DataScope>();
    for (const row of rows) {
      const existing = scopeMap.get(row.action);
      if (!existing || row.dataScope === "all") {
        scopeMap.set(row.action, row.dataScope as DataScope);
      }
    }

    return Array.from(scopeMap, ([action, dataScope]) => ({ action, dataScope }));
  }
}
