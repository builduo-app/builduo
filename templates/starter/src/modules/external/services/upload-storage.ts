import { z } from "zod";
import { defineService } from "@buildee/framework";

/**
 * Upload a file to the project's R2 namespace — POST /api/external/storage/objects
 */
export const uploadStorage = defineService({
  inputSchema: z.object({
    file: z.any(), // File object from multipart
    path: z.string().optional(),
  }),
  outputSchema: z.object({
    key: z.string(),
    size: z.number(),
  }),
  exposure: {
    api: {
      path: "/api/external/storage/objects",
      method: "POST",
      description: "Upload a file to the project's R2 bucket",
      tags: ["external-storage"],
      auth: false,
      contentType: "multipart",
    },
  },
  handler: async (ctx, input) => {
    const env = ctx.env as unknown as CloudflareBindings;
    const projectId = ctx.user?.projectId ?? "";

    const file = input.file as File;
    if (!file || !(file instanceof File)) {
      throw new Error("Missing or invalid file");
    }

    const subPath = input.path ? `${input.path.replace(/^\/+|\/+$/g, "")}/` : "";
    const key = `${projectId}/${subPath}${file.name}`;

    const buffer = await file.arrayBuffer();
    await env.R2_BUCKET.put(key, buffer);

    return { key: `${subPath}${file.name}`, size: buffer.byteLength };
  },
});
