import { z } from "zod";
import { eq } from "drizzle-orm";
import { ServiceError } from "@buildee/framework";
import type { ServiceDefinition } from "@buildee/framework";
import { users } from "../../rbac/schemas/db.js";

const inputSchema = z.object({
  id: z.string().uuid(),
});

const outputSchema = z.object({
  id: z.string().uuid(),
  email: z.string(),
  name: z.string().nullable(),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
});

export const getUser: ServiceDefinition<typeof inputSchema, typeof outputSchema> = {
  inputSchema,
  outputSchema,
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
};
