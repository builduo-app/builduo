import { z } from "zod";
import { eq } from "drizzle-orm";
import { ServiceError, defineService } from "@buildee/framework";
import { roles, permissions, rolePermissions } from "../../rbac/schemas/db.js";

/**
 * Assign a permission to a role — POST /api/external/roles/:role_id/permissions
 * Creates the role–permission association.
 */
export const assignPermission = defineService({
  inputSchema: z.object({
    role_id: z.string().uuid(),
    permission_id: z.string().uuid(),
  }),
  outputSchema: z.object({
    role_id: z.string().uuid(),
    permission_id: z.string().uuid(),
    assignedAt: z.string().datetime(),
  }),
  exposure: {
    api: {
      path: "/api/external/roles/{role_id}/permissions",
      method: "POST",
      description: "Assign a permission to a role",
      tags: ["external-assignments"],
      auth: false,
    },
  },
  handler: async (ctx, input) => {
    // Verify role exists
    const existingRoles = await (ctx.db as any)
      .select()
      .from(roles)
      .where(eq(roles.id, input.role_id));

    if (existingRoles.length === 0) {
      throw new ServiceError("NOT_FOUND", "Role not found", 404);
    }

    // Verify permission exists
    const existingPermissions = await (ctx.db as any)
      .select()
      .from(permissions)
      .where(eq(permissions.id, input.permission_id));

    if (existingPermissions.length === 0) {
      throw new ServiceError("NOT_FOUND", "Permission not found", 404);
    }

    // Assign permission to role
    try {
      const [created] = await (ctx.db as any)
        .insert(rolePermissions)
        .values({
          roleId: input.role_id,
          permissionId: input.permission_id,
        })
        .returning();

      return {
        role_id: created.roleId,
        permission_id: created.permissionId,
        assignedAt: created.assignedAt.toISOString(),
      };
    } catch (err: any) {
      if (err?.code === "23505" || err?.message?.includes("duplicate")) {
        throw new ServiceError("CONFLICT", "Permission already assigned to this role", 409);
      }
      throw err;
    }
  },
});
