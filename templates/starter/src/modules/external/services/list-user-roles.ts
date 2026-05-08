import { z } from "zod";
import { eq } from "drizzle-orm";
import { ServiceError } from "@buildee/framework";
import type { ServiceDefinition } from "@buildee/framework";
import { users, roles, userRoles } from "../../rbac/schemas/db.js";

const inputSchema = z.object({
  user_id: z.string().uuid(),
});

const outputSchema = z.object({
  roles: z.array(z.object({
    id: z.string().uuid(),
    name: z.string(),
    description: z.string().nullable(),
    assignedAt: z.string().datetime(),
  })),
});

export const listUserRoles: ServiceDefinition<typeof inputSchema, typeof outputSchema> = {
  inputSchema,
  outputSchema,
  exposure: {
    api: {
      path: "/api/external/users/{user_id}/roles",
      method: "GET",
      description: "List all roles assigned to a user",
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

    const rows = await (ctx.db as any)
      .select({
        id: roles.id,
        name: roles.name,
        description: roles.description,
        assignedAt: userRoles.assignedAt,
      })
      .from(userRoles)
      .innerJoin(roles, eq(userRoles.roleId, roles.id))
      .where(eq(userRoles.userId, input.user_id));

    return {
      roles: rows.map((r: any) => ({
        id: r.id,
        name: r.name,
        description: r.description,
        assignedAt: r.assignedAt.toISOString(),
      })),
    };
  },
};
