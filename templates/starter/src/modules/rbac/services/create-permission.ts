import { z } from "zod";
import { ServiceError } from "@buildee/framework";
import type { ServiceDefinition, ServiceContext } from "@buildee/framework";
import { permissions } from "../schemas/db.js";

/** Matches a valid `module:action` permission string (lowercase alphanumeric + hyphens) */
const PERMISSION_PATTERN = /^[a-z0-9-]+:[a-z0-9-]+$/;

/** Matches a wildcard permission string like `module:*` */
const WILDCARD_PERMISSION_PATTERN = /^[a-z0-9-]+:\*$/;

function isValidPermissionFormat(action: string): boolean {
  return PERMISSION_PATTERN.test(action) || WILDCARD_PERMISSION_PATTERN.test(action);
}

const inputSchema = z.object({
  action: z.string().min(1),
  description: z.string().optional(),
});

const outputSchema = z.object({
  id: z.string().uuid(),
  action: z.string(),
  description: z.string().nullable(),
});

/**
 * Create a new permission — POST /api/rbac/permissions
 * Validates action format, inserts a permission record, returns 201.
 * Returns 400 for invalid format, 409 for duplicate action.
 */
export const createPermission: ServiceDefinition<typeof inputSchema, typeof outputSchema> = {
  inputSchema,
  outputSchema,
  exposure: {
    api: {
      path: "/api/rbac/permissions",
      method: "POST",
      description: "Create a new permission",
      tags: ["rbac"],
      auth: true,
      permission: "rbac:manage-roles",
    },
  },
  handler: async (ctx, input) => {
    if (!isValidPermissionFormat(input.action)) {
      throw new ServiceError(
        "VALIDATION_ERROR",
        "Invalid permission format. Must be module:action or module:*",
        400,
      );
    }

    try {
      const [created] = await (ctx.db as any)
        .insert(permissions)
        .values({
          action: input.action,
          description: input.description ?? null,
        })
        .returning();

      return {
        id: created.id,
        action: created.action,
        description: created.description,
      };
    } catch (err: any) {
      if (err?.code === "23505" || err?.message?.includes("unique") || err?.message?.includes("duplicate")) {
        throw new ServiceError("CONFLICT", "Permission action already exists", 409);
      }
      throw err;
    }
  },
};
