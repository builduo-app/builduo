import { z } from "zod";

/**
 * Zod schema that validates a value is a File instance (from multipart/form-data).
 *
 * Options:
 * - maxSize: max file size in bytes
 * - mimeTypes: allowlist of MIME types (e.g. ["image/png", "application/pdf"])
 *
 * Usage:
 *   import { zFile } from "@buildee/framework";
 *   const inputSchema = z.object({
 *     file: zFile({ maxSize: 5 * 1024 * 1024, mimeTypes: ["image/png", "image/jpeg"] }),
 *     title: z.string(),
 *   });
 */
export interface ZFileOptions {
  /** Maximum file size in bytes */
  maxSize?: number;
  /** Allowed MIME types */
  mimeTypes?: string[];
}

export function zFile(options?: ZFileOptions) {
  let schema: z.ZodType<File> = z.instanceof(File);

  if (options?.maxSize) {
    const max = options.maxSize;
    schema = schema.refine((f) => f.size <= max, {
      message: `File exceeds maximum size of ${max} bytes`,
    });
  }

  if (options?.mimeTypes) {
    const allowed = options.mimeTypes;
    schema = schema.refine((f) => allowed.includes(f.type), {
      message: `File type must be one of: ${allowed.join(", ")}`,
    });
  }

  // ponytail: OpenAPI 3.1 represents file uploads as `type: string, format: binary`.
  // We attach .openapi() so @hono/zod-openapi generates correct spec docs.
  return (schema as any).openapi({ type: "string", format: "binary" });
}
