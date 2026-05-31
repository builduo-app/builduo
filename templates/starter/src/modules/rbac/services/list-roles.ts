import { z } from "zod";
import { defineService } from "@buildee/framework";
import { roles } from "../schemas/db.js";

/**
 * List all roles — GET /api/rbac/roles
 * Returns all role records with 200.
 */
export const listRoles = defineService({
  inputSchema: z.object({}),
  outputSchema: z.object({
    roles: z.array(
      z.object({
        id: z.string().uuid(),
        name: z.string(),
        description: z.string().nullable(),
        createdAt: z.string().datetime(),
        updatedAt: z.string().datetime(),
      }),
    ),
  }),
  exposure: {
    api: {
      path: "/api/rbac/roles",
      method: "GET",
      description: "List all roles",
      tags: ["rbac"],
      auth: true,
      permission: "rbac:manage-roles",
    },
  },
  handler: async (ctx) => {
    const allRoles = await (ctx.db as any).select().from(roles);

    return {
      roles: allRoles.map((r: any) => ({
        id: r.id,
        name: r.name,
        description: r.description,
        createdAt: r.createdAt.toISOString(),
        updatedAt: r.updatedAt.toISOString(),
      })),
    };
  },
});
