import { z } from "zod";
import { and, eq } from "drizzle-orm";
import { ServiceError } from "@buildee/framework";
import type { ServiceDefinition } from "@buildee/framework";
import { userRoles } from "../../rbac/schemas/db.js";

const inputSchema = z.object({
  user_id: z.string().uuid(),
  role_id: z.string().uuid(),
});

const outputSchema = z.object({
  success: z.boolean(),
});

export const unassignRole: ServiceDefinition<typeof inputSchema, typeof outputSchema> = {
  inputSchema,
  outputSchema,
  exposure: {
    api: {
      path: "/api/external/users/roles",
      method: "DELETE",
      description: "Remove a role from a user",
      tags: ["external-assignments"],
      auth: false,
    },
  },
  handler: async (ctx, input) => {
    const rows = await (ctx.db as any)
      .delete(userRoles)
      .where(and(
        eq(userRoles.userId, input.user_id),
        eq(userRoles.roleId, input.role_id),
      ))
      .returning();

    if (rows.length === 0) {
      throw new ServiceError("NOT_FOUND", "Role assignment not found", 404);
    }

    return { success: true };
  },
};
