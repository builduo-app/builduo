import { defineService } from "@buildee/framework";
import { z } from "zod";

/**
 * Create a folder in Google Drive.
 * Exposed as API + MCP tool.
 */
export const createFolder = defineService({
  inputSchema: z.object({
    name: z.string().min(1),
    parentFolderId: z.string().optional(),
  }),
  outputSchema: z.object({
    folderId: z.string(),
    name: z.string(),
  }),
  exposure: {
    api: {
      path: "/api/google-drive/create-folder",
      method: "POST",
      description: "Create a folder in Google Drive",
      tags: ["google-drive"],
      auth: true,
      permission: "google-drive:write",
    },
    mcp: {
      name: "create_folder_google_drive",
      description: "Create a new folder in Google Drive",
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

    const fileMetadata: Record<string, unknown> = {
      name: input.name,
      mimeType: "application/vnd.google-apps.folder",
    };
    if (input.parentFolderId) {
      fileMetadata.parents = [input.parentFolderId];
    }

    const res = await drive.files.create({
      requestBody: fileMetadata,
      fields: "id, name",
    });

    return {
      folderId: res.data.id ?? "",
      name: res.data.name ?? input.name,
    };
  },
});
