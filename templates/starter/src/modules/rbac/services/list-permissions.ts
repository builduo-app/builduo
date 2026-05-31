import { z } from "zod";
import { defineService } from "@buildee/framework";
import { permissions } from "../schemas/db.js";

/**
 * List all permissions — GET /api/rbac/permissions
 * Returns all permission records with 200.
 */
export const listPermissions = defineService({
  inputSchema: z.object({}),
  outputSchema: z.object({
    permissions: z.array(
      z.object({
        id: z.string().uuid(),
        action: z.string(),
        description: z.string().nullable(),
      }),
    ),
  }),
  exposure: {
    api: {
      path: "/api/rbac/permissions",
      method: "GET",
      description: "List all permissions",
      tags: ["rbac"],
      auth: true,
      permission: "rbac:manage-roles",
    },
  },
  handler: async (ctx) => {
    const allPermissions = await (ctx.db as any).select().from(permissions);

    return {
      permissions: allPermissions.map((p: any) => ({
        id: p.id,
        action: p.action,
        description: p.description,
      })),
    };
  },
});
