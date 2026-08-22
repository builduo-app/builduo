import { z } from "zod";
import { defineService, ServiceError } from "@buildee/framework";
import { getObject } from "../../../lib/object-manager.js";

/**
 * Download a file from the project's R2 namespace — GET /api/external/storage/objects/download
 * Returns base64-encoded content + metadata (framework forces JSON responses).
 */
export const downloadStorage = defineService({
  inputSchema: z.object({
    key: z.string().min(1),
  }),
  outputSchema: z.object({
    filename: z.string(),
    mimeType: z.string(),
    size: z.number(),
    base64: z.string(),
  }),
  exposure: {
    api: {
      path: "/api/external/storage/objects/download",
      method: "GET",
      description: "Download a file from the project's R2 bucket",
      tags: ["external-storage"],
      auth: false,
    },
  },
  handler: async (ctx, input) => {
    const env = ctx.env as unknown as CloudflareBindings;
    const projectId = ctx.user?.projectId ?? "";
    const fullKey = `${projectId}/${input.key}`;

    try {
      const { objectArrayBuffer, mimeType } = await getObject(env, fullKey);

      // Convert ArrayBuffer to base64
      const bytes = new Uint8Array(objectArrayBuffer);
      let binary = "";
      for (let i = 0; i < bytes.length; i++) {
        binary += String.fromCharCode(bytes[i]);
      }
      const base64 = btoa(binary);

      const filename = input.key.split("/").pop() ?? input.key;

      return { filename, mimeType, size: objectArrayBuffer.byteLength, base64 };
    } catch {
      throw new ServiceError("NOT_FOUND", "File not found", 404);
    }
  },
});
