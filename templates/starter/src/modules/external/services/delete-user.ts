import { z } from "zod";
import { eq } from "drizzle-orm";
import { ServiceError } from "@buildee/framework";
import type { ServiceDefinition } from "@buildee/framework";
import { users } from "../../rbac/schemas/db.js";

const inputSchema = z.object({
  id: z.string().uuid(),
});

const outputSchema = z.object({
  success: z.boolean(),
});

export const deleteUser: ServiceDefinition<typeof inputSchema, typeof outputSchema> = {
  inputSchema,
  outputSchema,
  exposure: {
    api: {
      path: "/api/external/users/{id}",
      method: "DELETE",
      description: "Delete a user",
      tags: ["external-users"],
      auth: false,
    },
  },
  handler: async (ctx, input) => {
    const rows = await (ctx.db as any)
      .delete(users)
      .where(eq(users.id, input.id))
      .returning();

    if (rows.length === 0) {
      throw new ServiceError("NOT_FOUND", "User not found", 404);
    }

    return { success: true };
  },
};
