import { defineService } from "@buildee/framework";
import { z } from "zod";

/**
 * Download a file from Google Drive.
 * Exposed as API + MCP tool.
 */
export const downloadFile = defineService({
  inputSchema: z.object({
    fileId: z.string().min(1),
  }),
  outputSchema: z.object({
    name: z.string(),
    mimeType: z.string(),
    content: z.string(),
  }),
  exposure: {
    api: {
      path: "/api/google-drive/download",
      method: "POST",
      description: "Download a file from Google Drive",
      tags: ["google-drive"],
      auth: true,
      permission: "google-drive:read",
    },
    mcp: {
      name: "download_google_drive",
      description: "Download a file from Google Drive by file ID",
    },
  },
  handler: async (ctx, input) => {
    const { google } = await import("googleapis");

    const keyBase64 = (ctx.env as Record<string, string>).GOOGLE_SERVICE_ACCOUNT_KEY;
    const credentials = JSON.parse(atob(keyBase64));

    const auth = new google.auth.GoogleAuth({
      credentials,
      scopes: ["https://www.googleapis.com/auth/drive.readonly"],
    });

    const drive = google.drive({ version: "v3", auth });

    // Get file metadata
    const metaRes = await drive.files.get({
      fileId: input.fileId,
      fields: "name, mimeType",
    });

    // Get file content
    const contentRes = await drive.files.get(
      { fileId: input.fileId, alt: "media" },
      { responseType: "text" },
    );

    return {
      name: metaRes.data.name ?? "",
      mimeType: metaRes.data.mimeType ?? "",
      content: typeof contentRes.data === "string" ? contentRes.data : JSON.stringify(contentRes.data),
    };
  },
});
