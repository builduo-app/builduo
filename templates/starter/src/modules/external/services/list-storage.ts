import { z } from "zod";
import { defineService } from "@buildee/framework";
import { listObjects } from "../../../lib/object-manager.js";

/**
 * List objects in the project's R2 namespace — GET /api/external/storage/objects
 */
export const listStorage = defineService({
  inputSchema: z.object({
    prefix: z.string().optional(),
    cursor: z.string().optional(),
    limit: z.coerce.number().int().min(1).max(1000).optional(),
  }),
  outputSchema: z.object({
    objects: z.array(
      z.object({
        key: z.string(),
        size: z.number(),
        lastModified: z.string(),
        etag: z.string(),
      }),
    ),
    truncated: z.boolean(),
    cursor: z.string().optional(),
    delimitedPrefixes: z.array(z.string()),
  }),
  exposure: {
    api: {
      path: "/api/external/storage/objects",
      method: "GET",
      description: "List objects in the project's R2 bucket",
      tags: ["external-storage"],
      auth: false,
    },
  },
  handler: async (ctx, input) => {
    const env = ctx.env as unknown as CloudflareBindings;
    const projectId = ctx.user?.projectId ?? "";
    const nsPrefix = `${projectId}/`;
    const fullPrefix = nsPrefix + (input.prefix ?? "");

    const result = await listObjects(env, {
      prefix: fullPrefix,
      cursor: input.cursor,
      limit: input.limit,
    });

    // Strip the project namespace prefix from returned keys
    const objects = result.objects.map((obj) => ({
      ...obj,
      key: obj.key.startsWith(nsPrefix) ? obj.key.slice(nsPrefix.length) : obj.key,
    }));

    const delimitedPrefixes = result.delimitedPrefixes.map((p) =>
      p.startsWith(nsPrefix) ? p.slice(nsPrefix.length) : p,
    );

    return {
      objects,
      truncated: result.truncated,
      cursor: result.cursor,
      delimitedPrefixes,
    };
  },
});
