import { z } from "zod";
import { eq } from "drizzle-orm";
import { ServiceError, defineService } from "@buildee/framework";
import { users } from "../../../db/auth-schema.js";
import { roles, userRoles } from "../../rbac/schemas/db.js";

/**
 * Assign a role to a user — POST /api/external/users/:user_id/roles
 * Creates the user–role association.
 */
export const assignRole = defineService({
  inputSchema: z.object({
    user_id: z.string().uuid(),
    role_id: z.string().uuid(),
  }),
  outputSchema: z.object({
    user_id: z.string(),
    role_id: z.string().uuid(),
    assignedAt: z.string().datetime(),
  }),
  exposure: {
    api: {
      path: "/api/external/users/{user_id}/roles",
      method: "POST",
      description: "Assign a role to a user",
      tags: ["external-assignments"],
      auth: false,
    },
  },
  handler: async (ctx, input) => {
    // Verify user exists
    const existingUsers = await (ctx.db as any)
      .select()
      .from(users)
      .where(eq(users.id, input.user_id));

    if (existingUsers.length === 0) {
      throw new ServiceError("NOT_FOUND", "User not found", 404);
    }

    // Verify role exists
    const existingRoles = await (ctx.db as any)
      .select()
      .from(roles)
      .where(eq(roles.id, input.role_id));

    if (existingRoles.length === 0) {
      throw new ServiceError("NOT_FOUND", "Role not found", 404);
    }

    // Assign role to user
    try {
      const [created] = await (ctx.db as any)
        .insert(userRoles)
        .values({
          userId: input.user_id,
          roleId: input.role_id,
        })
        .returning();

      return {
        user_id: created.userId,
        role_id: created.roleId,
        assignedAt: created.assignedAt.toISOString(),
      };
    } catch (err: any) {
      if (err?.code === "23505" || err?.message?.includes("duplicate")) {
        throw new ServiceError("CONFLICT", "Role already assigned to this user", 409);
      }
      throw err;
    }
  },
});
