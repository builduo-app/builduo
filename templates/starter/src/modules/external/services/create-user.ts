import { z } from "zod";
import { ServiceError, defineService } from "@buildee/framework";
import { users } from "../../rbac/schemas/db.js";

export const createUser = defineService({
  inputSchema: z.object({
    email: z.string().email().max(255),
    name: z.string().max(255).optional(),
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
      path: "/api/external/users",
      method: "POST",
      description: "Create a new user",
      tags: ["external-users"],
      auth: false,
    },
  },
  handler: async (ctx, input) => {
    try {
      const [created] = await (ctx.db as any)
        .insert(users)
        .values({ email: input.email, name: input.name ?? null })
        .returning();

      return {
        id: created.id,
        email: created.email,
        name: created.name,
        createdAt: created.createdAt.toISOString(),
        updatedAt: created.updatedAt.toISOString(),
      };
    } catch (err: any) {
      if (err?.code === "23505" || err?.message?.includes("unique") || err?.message?.includes("duplicate")) {
        throw new ServiceError("CONFLICT", "Email already exists", 409);
      }
      throw err;
    }
  },
});
