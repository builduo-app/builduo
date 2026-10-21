import { z } from "zod";
import { eq } from "drizzle-orm";
import { ServiceError, defineService } from "@buildee/framework";
import { users } from "../../../db/auth-schema.js";
import { userRoles, roles } from "../schemas/db.js";

/**
 * Get current user's profile — GET /api/me
 * Returns the authenticated user's profile with their assigned roles.
 */
export const getProfile = defineService({
  inputSchema: z.object({}),
  outputSchema: z.object({
    id: z.string().uuid(),
    email: z.string(),
    name: z.string(),
    image: z.string().nullable(),
    emailVerified: z.boolean(),
    roles: z.array(z.string()),
    createdAt: z.string().datetime(),
    updatedAt: z.string().datetime(),
  }),
  exposure: {
    api: {
      path: "/api/me",
      method: "GET",
      description: "Get the current authenticated user's profile",
      tags: ["auth"],
      auth: true,
    },
  },
  handler: async (ctx) => {
    if (!ctx.user) {
      throw new ServiceError("UNAUTHORIZED", "Not authenticated", 401);
    }

    const rows = await (ctx.db as any)
      .select()
      .from(users)
      .where(eq(users.id, ctx.user.id));

    if (rows.length === 0) {
      throw new ServiceError("NOT_FOUND", "User not found", 404);
    }

    const u = rows[0];

    const userRoleRows = await (ctx.db as any)
      .select({ name: roles.name })
      .from(userRoles)
      .innerJoin(roles, eq(userRoles.roleId, roles.id))
      .where(eq(userRoles.userId, ctx.user.id));

    return {
      id: u.id,
      email: u.email,
      name: u.name,
      image: u.image ?? null,
      emailVerified: u.emailVerified,
      roles: userRoleRows.map((r: any) => r.name),
      createdAt: u.createdAt.toISOString(),
      updatedAt: u.updatedAt.toISOString(),
    };
  },
});
