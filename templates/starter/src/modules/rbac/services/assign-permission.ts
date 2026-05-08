import { z } from "zod";
import { eq } from "drizzle-orm";
import { ServiceError } from "@buildee/framework";
import type { ServiceDefinition } from "@buildee/framework";
import { roles, permissions, rolePermissions } from "../schemas/db.js";

const inputSchema = z.object({
  role_id: z.string().uuid(),
  permission_id: z.string().uuid(),
});

const outputSchema = z.object({
  role_id: z.string().uuid(),
  permission_id: z.string().uuid(),
  assigned_at: z.string().datetime(),
});

/**
 * Assign a permission to a role — POST /api/rbac/roles/permissions
 * Validates that both role and permission exist, inserts the assignment, returns 201.
 * Returns 404 if role or permission not found, 409 if already assigned.
 */
export const assignPermission: ServiceDefinition<typeof inputSchema, typeof outputSchema> = {
  inputSchema,
  outputSchema,
  exposure: {
    api: {
      path: "/api/rbac/roles/permissions",
      method: "POST",
      description: "Assign a permission to a role",
      tags: ["rbac"],
      auth: true,
      permission: "rbac:manage-roles",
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
        assigned_at: created.assignedAt.toISOString(),
      };
    } catch (err: any) {
      if (err?.code === "23505" || err?.message?.includes("unique") || err?.message?.includes("duplicate")) {
        throw new ServiceError("CONFLICT", "Permission already assigned to role", 409);
      }
      throw err;
    }
  },
};
