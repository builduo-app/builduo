import { z } from "zod";
import { ServiceError } from "@buildee/framework";
import type { ServiceDefinition, ServiceContext } from "@buildee/framework";
import { roles } from "../schemas/db.js";

const inputSchema = z.object({
  name: z.string().min(1).max(100),
  description: z.string().optional(),
});

const outputSchema = z.object({
  id: z.string().uuid(),
  name: z.string(),
  description: z.string().nullable(),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
});

/**
 * Create a new role — POST /api/rbac/roles
 * Inserts a role record and returns 201, or 409 if the name is taken.
 */
export const createRole: ServiceDefinition<typeof inputSchema, typeof outputSchema> = {
  inputSchema,
  outputSchema,
  exposure: {
    api: {
      path: "/api/rbac/roles",
      method: "POST",
      description: "Create a new role",
      tags: ["rbac"],
      auth: true,
      permission: "rbac:manage-roles",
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
      // PostgreSQL unique violation error code: 23505
      if (err?.code === "23505" || err?.message?.includes("unique") || err?.message?.includes("duplicate")) {
        throw new ServiceError("CONFLICT", "Role name already exists", 409);
      }
      throw err;
    }
  },
};
