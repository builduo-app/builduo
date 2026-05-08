import { z } from "zod";
import { and, eq } from "drizzle-orm";
import { ServiceError } from "@buildee/framework";
import type { ServiceDefinition } from "@buildee/framework";
import { rolePermissions } from "../../rbac/schemas/db.js";

const inputSchema = z.object({
  role_id: z.string().uuid(),
  permission_id: z.string().uuid(),
});

const outputSchema = z.object({
  success: z.boolean(),
});

export const unassignPermission: ServiceDefinition<typeof inputSchema, typeof outputSchema> = {
  inputSchema,
  outputSchema,
  exposure: {
    api: {
      path: "/api/external/roles/permissions",
      method: "DELETE",
      description: "Remove a permission from a role",
      tags: ["external-assignments"],
      auth: false,
    },
  },
  handler: async (ctx, input) => {
    const rows = await (ctx.db as any)
      .delete(rolePermissions)
      .where(and(
        eq(rolePermissions.roleId, input.role_id),
        eq(rolePermissions.permissionId, input.permission_id),
      ))
      .returning();

    if (rows.length === 0) {
      throw new ServiceError("NOT_FOUND", "Permission assignment not found", 404);
    }

    return { success: true };
  },
};
