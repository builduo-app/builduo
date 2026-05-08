import { z } from "zod";
import type { ServiceDefinition } from "@buildee/framework";
import { users } from "../../rbac/schemas/db.js";

const inputSchema = z.object({});

const outputSchema = z.object({
  users: z.array(z.object({
    id: z.string().uuid(),
    email: z.string(),
    name: z.string().nullable(),
    createdAt: z.string().datetime(),
    updatedAt: z.string().datetime(),
  })),
});

export const listUsers: ServiceDefinition<typeof inputSchema, typeof outputSchema> = {
  inputSchema,
  outputSchema,
  exposure: {
    api: {
      path: "/api/external/users",
      method: "GET",
      description: "List all users",
      tags: ["external-users"],
      auth: false,
    },
  },
  handler: async (ctx) => {
    const rows = await (ctx.db as any).select().from(users);
    return {
      users: rows.map((r: any) => ({
        id: r.id,
        email: r.email,
        name: r.name,
        createdAt: r.createdAt.toISOString(),
        updatedAt: r.updatedAt.toISOString(),
      })),
    };
  },
};
