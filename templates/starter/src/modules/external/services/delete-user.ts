import { z } from "zod";
import { eq } from "drizzle-orm";
import { ServiceError, defineService } from "@buildee/framework";
import { users } from "../../../db/auth-schema.js";

export const deleteUser = defineService({
  inputSchema: z.object({
    id: z.string().uuid(),
  }),
  outputSchema: z.object({
    success: z.boolean(),
  }),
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
});
