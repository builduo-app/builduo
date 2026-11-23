/**
 * R2 object-storage manager.
 *
 * Provides helpers to get, upload, and delete objects in the
 * Cloudflare R2 bucket bound to `env.R2_BUCKET`.
 *
 * Includes a built-in MIME-type map derived from file extensions
 * and falls back to `application/octet-stream` for unknown types.
 *
 * Usage:
 *   import { getObject, uploadObject, deleteObject, listObjects } from "../lib/object-manager";
 *   const { object, objectArrayBuffer, mimeType } = await getObject(env, "path/to/file.pdf");
 *   const key = await uploadObject(env, file);
 *   await deleteObject(env, key);
 *   const { objects, truncated, cursor } = await listObjects(env, { prefix: "mydir/" });
 */

const mimeTypes = {
  jpg: "image/jpg",
  png: "image/png",
  txt: "text/plain",
  pdf: "application/pdf",
  doc: "application/msword",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xls: "application/vnd.ms-excel",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  gif: "image/gif",
  jpeg: "image/jpeg",
  svg: "image/svg+xml",
  mp3: "audio/mpeg",
  mp4: "video/mp4",
  wav: "audio/wav",
  json: "application/json",
  xml: "application/xml",
  zip: "application/zip",
  html: "text/html",
  css: "text/css",
  js: "application/javascript",
  ts: "application/typescript",
};

export const getObject = async (env: CloudflareBindings, path: string) => {
  const object = await env.R2_BUCKET.get(path);

  if (object === null) {
    throw new Error("File not found");
  }

  const objectArrayBuffer = await object.arrayBuffer();
  const extension = object.key.split(".").pop();
  const mimeType =
    mimeTypes?.[extension as keyof typeof mimeTypes] ||
    "application/octet-stream";

  return { object, objectArrayBuffer, mimeType };
};

export const uploadObject = async (env: CloudflareBindings, file: File) => {
  const fileBuffer = await file.arrayBuffer();
  const fullName = file.name;
  const ext = fullName.split(".").pop();
  const path = `buildee/${fullName}.${ext}`;
  const r2Obj = await env.R2_BUCKET.put(path, fileBuffer);
  if (!r2Obj) throw new Error(`Upload of ${fullName} failed`);
  return r2Obj.key;
};

export const deleteObject = async (env: CloudflareBindings, path: string) => {
  await env.R2_BUCKET.delete(path);
};

export interface ListObjectsOptions {
  prefix?: string;
  cursor?: string;
  delimiter?: string;
  limit?: number;
}

export interface ListObjectsResult {
  objects: { key: string; size: number; lastModified: string; etag: string }[];
  truncated: boolean;
  cursor?: string;
  delimitedPrefixes: string[];
}

export const listObjects = async (
  env: CloudflareBindings,
  options: ListObjectsOptions = {},
): Promise<ListObjectsResult> => {
  const listed = await env.R2_BUCKET.list({
    prefix: options.prefix,
    cursor: options.cursor,
    delimiter: options.delimiter,
    limit: options.limit ?? 100,
  });

  return {
    objects: listed.objects.map((obj) => ({
      key: obj.key,
      size: obj.size,
      lastModified: obj.uploaded.toISOString(),
      etag: obj.etag,
    })),
    truncated: listed.truncated,
    cursor: listed.truncated ? listed.cursor : undefined,
    delimitedPrefixes: listed.delimitedPrefixes ?? [],
  };
};
