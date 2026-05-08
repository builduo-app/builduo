import { z } from "zod";
import { eq } from "drizzle-orm";
import { ServiceError } from "@buildee/framework";
import type { ServiceDefinition } from "@buildee/framework";
import { users, roles, userRoles } from "../schemas/db.js";

const inputSchema = z.object({
  user_id: z.string().uuid(),
  role_id: z.string().uuid(),
});

const outputSchema = z.object({
  user_id: z.string().uuid(),
  role_id: z.string().uuid(),
  assigned_at: z.string().datetime(),
});

/**
 * Assign a role to a user — POST /api/rbac/users/roles
 * Validates that both user and role exist, inserts the assignment, returns 201.
 * Returns 404 if user or role not found, 409 if already assigned.
 */
export const assignRole: ServiceDefinition<typeof inputSchema, typeof outputSchema> = {
  inputSchema,
  outputSchema,
  exposure: {
    api: {
      path: "/api/rbac/users/roles",
      method: "POST",
      description: "Assign a role to a user",
      tags: ["rbac"],
      auth: true,
      permission: "rbac:manage-roles",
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
        assigned_at: created.assignedAt.toISOString(),
      };
    } catch (err: any) {
      if (err?.code === "23505" || err?.message?.includes("unique") || err?.message?.includes("duplicate")) {
        throw new ServiceError("CONFLICT", "Role already assigned to user", 409);
      }
      throw err;
    }
  },
};
