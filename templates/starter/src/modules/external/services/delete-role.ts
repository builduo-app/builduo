import { z } from "zod";
import { eq } from "drizzle-orm";
import { ServiceError, defineService } from "@buildee/framework";
import { roles } from "../../rbac/schemas/db.js";

export const deleteRole = defineService({
  inputSchema: z.object({
    id: z.string().uuid(),
  }),
  outputSchema: z.object({
    success: z.boolean(),
  }),
  exposure: {
    api: {
      path: "/api/external/roles/{id}",
      method: "DELETE",
      description: "Delete a role (cascades to user-role and role-permission assignments)",
      tags: ["external-roles"],
      auth: false,
    },
  },
  handler: async (ctx, input) => {
    const rows = await (ctx.db as any)
      .delete(roles)
      .where(eq(roles.id, input.id))
      .returning();

    if (rows.length === 0) {
      throw new ServiceError("NOT_FOUND", "Role not found", 404);
    }

    return { success: true };
  },
});
