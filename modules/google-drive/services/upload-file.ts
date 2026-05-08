import { defineService } from "@buildee/framework";
import { z } from "zod";
import { Readable } from "stream";

/**
 * Upload a file to Google Drive.
 * Exposed as API + MCP tool.
 */
export const uploadFile = defineService({
  inputSchema: z.object({
    name: z.string().min(1),
    mimeType: z.string().min(1),
    content: z.string().min(1),
    parentFolderId: z.string().optional(),
  }),
  outputSchema: z.object({
    fileId: z.string(),
    name: z.string(),
  }),
  exposure: {
    api: {
      path: "/api/google-drive/upload",
      method: "POST",
      description: "Upload a file to Google Drive",
      tags: ["google-drive"],
      auth: true,
      permission: "google-drive:write",
    },
    mcp: {
      name: "upload_google_drive",
      description: "Upload a file to Google Drive with the given name and content",
    },
  },
  handler: async (ctx, input) => {
    const { google } = await import("googleapis");

    const keyBase64 = (ctx.env as Record<string, string>).GOOGLE_SERVICE_ACCOUNT_KEY;
    const credentials = JSON.parse(atob(keyBase64));

    const auth = new google.auth.GoogleAuth({
      credentials,
      scopes: ["https://www.googleapis.com/auth/drive.file"],
    });

    const drive = google.drive({ version: "v3", auth });

    const fileMetadata: Record<string, unknown> = { name: input.name };
    if (input.parentFolderId) {
      fileMetadata.parents = [input.parentFolderId];
    }

    const res = await drive.files.create({
      requestBody: fileMetadata,
      media: {
        mimeType: input.mimeType,
        body: Readable.from(Buffer.from(input.content)),
      },
      fields: "id, name",
    });

    return {
      fileId: res.data.id ?? "",
      name: res.data.name ?? input.name,
    };
  },
});
