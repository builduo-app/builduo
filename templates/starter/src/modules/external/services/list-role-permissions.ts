import { z } from "zod";
import { eq } from "drizzle-orm";
import { ServiceError } from "@buildee/framework";
import type { ServiceDefinition } from "@buildee/framework";
import { roles, permissions, rolePermissions } from "../../rbac/schemas/db.js";

const inputSchema = z.object({
  role_id: z.string().uuid(),
});

const outputSchema = z.object({
  permissions: z.array(z.object({
    id: z.string().uuid(),
    action: z.string(),
    description: z.string().nullable(),
    assignedAt: z.string().datetime(),
  })),
});

export const listRolePermissions: ServiceDefinition<typeof inputSchema, typeof outputSchema> = {
  inputSchema,
  outputSchema,
  exposure: {
    api: {
      path: "/api/external/roles/{role_id}/permissions",
      method: "GET",
      description: "List all permissions assigned to a role",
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

    const rows = await (ctx.db as any)
      .select({
        id: permissions.id,
        action: permissions.action,
        description: permissions.description,
        assignedAt: rolePermissions.assignedAt,
      })
      .from(rolePermissions)
      .innerJoin(permissions, eq(rolePermissions.permissionId, permissions.id))
      .where(eq(rolePermissions.roleId, input.role_id));

    return {
      permissions: rows.map((p: any) => ({
        id: p.id,
        action: p.action,
        description: p.description,
        assignedAt: p.assignedAt.toISOString(),
      })),
    };
  },
};
