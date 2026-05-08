import { z } from "zod";
import { eq } from "drizzle-orm";
import { ServiceError } from "@buildee/framework";
import type { ServiceDefinition } from "@buildee/framework";
import { users } from "../../rbac/schemas/db.js";

const inputSchema = z.object({
  id: z.string().uuid(),
  email: z.string().email().max(255).optional(),
  name: z.string().max(255).optional(),
});

const outputSchema = z.object({
  id: z.string().uuid(),
  email: z.string(),
  name: z.string().nullable(),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
});

export const updateUser: ServiceDefinition<typeof inputSchema, typeof outputSchema> = {
  inputSchema,
  outputSchema,
  exposure: {
    api: {
      path: "/api/external/users/{id}",
      method: "PUT",
      description: "Update a user",
      tags: ["external-users"],
      auth: false,
    },
  },
  handler: async (ctx, input) => {
    const { id, ...updates } = input;
    const values: Record<string, unknown> = { updatedAt: new Date() };
    if (updates.email !== undefined) values.email = updates.email;
    if (updates.name !== undefined) values.name = updates.name;

    try {
      const rows = await (ctx.db as any)
        .update(users)
        .set(values)
        .where(eq(users.id, id))
        .returning();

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
    } catch (err: any) {
      if (err instanceof ServiceError) throw err;
      if (err?.code === "23505" || err?.message?.includes("unique") || err?.message?.includes("duplicate")) {
        throw new ServiceError("CONFLICT", "Email already exists", 409);
      }
      throw err;
    }
  },
};
