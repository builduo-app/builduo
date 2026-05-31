import { z } from "zod";
import { eq } from "drizzle-orm";
import { ServiceError, defineService } from "@buildee/framework";
import { roles } from "../../rbac/schemas/db.js";

export const updateRole = defineService({
  inputSchema: z.object({
    id: z.string().uuid(),
    name: z.string().min(1).max(100).optional(),
    description: z.string().optional(),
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
      path: "/api/external/roles/{id}",
      method: "PUT",
      description: "Update a role",
      tags: ["external-roles"],
      auth: false,
    },
  },
  handler: async (ctx, input) => {
    const { id, ...updates } = input;
    const values: Record<string, unknown> = { updatedAt: new Date() };
    if (updates.name !== undefined) values.name = updates.name;
    if (updates.description !== undefined) values.description = updates.description;

    try {
      const rows = await (ctx.db as any)
        .update(roles)
        .set(values)
        .where(eq(roles.id, id))
        .returning();

      if (rows.length === 0) {
        throw new ServiceError("NOT_FOUND", "Role not found", 404);
      }

      const r = rows[0];
      return {
        id: r.id,
        name: r.name,
        description: r.description,
        createdAt: r.createdAt.toISOString(),
        updatedAt: r.updatedAt.toISOString(),
      };
    } catch (err: any) {
      if (err instanceof ServiceError) throw err;
      if (err?.code === "23505" || err?.message?.includes("unique") || err?.message?.includes("duplicate")) {
        throw new ServiceError("CONFLICT", "Role name already exists", 409);
      }
      throw err;
    }
  },
});
