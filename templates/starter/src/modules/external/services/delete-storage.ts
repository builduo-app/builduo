import { z } from "zod";
import { defineService, ServiceError } from "@buildee/framework";
import { deleteObject } from "../../../lib/object-manager.js";

/**
 * Delete a file from the project's R2 namespace — DELETE /api/external/storage/objects
 */
export const deleteStorage = defineService({
  inputSchema: z.object({
    key: z.string().min(1),
  }),
  outputSchema: z.object({
    success: z.boolean(),
  }),
  exposure: {
    api: {
      path: "/api/external/storage/objects",
      method: "DELETE",
      description: "Delete a file from the project's R2 bucket",
      tags: ["external-storage"],
      auth: false,
    },
  },
  handler: async (ctx, input) => {
    const env = ctx.env as unknown as CloudflareBindings;
    const projectId = ctx.user?.projectId ?? "";
    const fullKey = `${projectId}/${input.key}`;

    // Validate key belongs to this project's namespace
    if (!fullKey.startsWith(`${projectId}/`)) {
      throw new ServiceError("FORBIDDEN", "Cannot delete objects outside project namespace", 403);
    }

    await deleteObject(env, fullKey);
    return { success: true };
  },
});
