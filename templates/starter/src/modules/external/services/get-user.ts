import { z } from "zod";
import { eq } from "drizzle-orm";
import { ServiceError, defineService } from "@buildee/framework";
import { users } from "../../../db/auth-schema.js";

export const getUser = defineService({
  inputSchema: z.object({
    id: z.string().uuid(),
  }),
  outputSchema: z.object({
    id: z.string().uuid(),
    email: z.string(),
    name: z.string().nullable(),
    createdAt: z.string().datetime(),
    updatedAt: z.string().datetime(),
  }),
  exposure: {
    api: {
      path: "/api/external/users/{id}",
      method: "GET",
      description: "Get a user by ID",
      tags: ["external-users"],
      auth: false,
    },
  },
  handler: async (ctx, input) => {
    const rows = await (ctx.db as any)
      .select()
      .from(users)
      .where(eq(users.id, input.id));

    if (rows.length === 0) {
      throw new ServiceError("NOT_FOUND", "User not found", 404);
    }

    const r = rows[0];
    return {
      id: r.id,
      email: r.email,
      name: r.name,
      createdAt: r.createdAt.toISOString(),
      updatedAt: r.updatedAt.toISOString(),
    };
  },
});
