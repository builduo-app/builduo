import { z } from "zod";
import { ServiceError, defineService } from "@buildee/framework";
import { roles } from "../../rbac/schemas/db.js";

/**
 * Create a role — POST /api/external/roles
 * Creates a new role record.
 */
export const createRole = defineService({
  inputSchema: z.object({
    name: z.string().min(1).max(100),
    description: z.string().max(500).optional(),
  }),
  outputSchema: z.object({
    id: z.string().uuid(),
    name: z.string(),
    description: z.string().nullable(),
    createdAt: z.string().datetime(),
    updatedAt: z.string().datetime(),
  }),
  exposure: {
    api: {
      path: "/api/external/roles",
      method: "POST",
      description: "Create a new role",
      tags: ["external-roles"],
      auth: false,
    },
  },
  handler: async (ctx, input) => {
    try {
      const [created] = await (ctx.db as any)
        .insert(roles)
        .values({
          name: input.name,
          description: input.description ?? null,
        })
        .returning();

      return {
        id: created.id,
        name: created.name,
        description: created.description,
        createdAt: created.createdAt.toISOString(),
        updatedAt: created.updatedAt.toISOString(),
      };
    } catch (err: any) {
      if (err?.code === "23505" || err?.message?.includes("duplicate")) {
        throw new ServiceError("CONFLICT", "Role name already exists", 409);
      }
      throw err;
    }
  },
});
