import { z } from "zod";
import type { ServiceDefinition } from "@buildee/framework";
import { permissions } from "../schemas/db.js";

const inputSchema = z.object({});

const outputSchema = z.object({
  permissions: z.array(
    z.object({
      id: z.string().uuid(),
      action: z.string(),
      description: z.string().nullable(),
    }),
  ),
});

/**
 * List all permissions — GET /api/rbac/permissions
 * Returns all permission records with 200.
 */
export const listPermissions: ServiceDefinition<typeof inputSchema, typeof outputSchema> = {
  inputSchema,
  outputSchema,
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
};
