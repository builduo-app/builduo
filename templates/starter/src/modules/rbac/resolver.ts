import type { PermissionResolver } from "@buildee/framework";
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
}
