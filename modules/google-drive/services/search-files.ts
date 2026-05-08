import { defineService } from "@buildee/framework";
import { z } from "zod";

/**
 * Search files in Google Drive by query.
 * Exposed as API + MCP tool.
 */
export const searchFiles = defineService({
  inputSchema: z.object({
    query: z.string().min(1),
    maxResults: z.number().min(1).max(100).optional().default(20),
  }),
  outputSchema: z.object({
    files: z.array(z.object({
      fileId: z.string(),
      name: z.string(),
      mimeType: z.string(),
      createdTime: z.string(),
    })),
    resultCount: z.number(),
  }),
  exposure: {
    api: {
      path: "/api/google-drive/search",
      method: "POST",
      description: "Search files in Google Drive",
      tags: ["google-drive"],
      auth: true,
      permission: "google-drive:read",
    },
    mcp: {
      name: "search_google_drive",
      description: "Search for files in Google Drive using a query string",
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

    const res = await drive.files.list({
      q: input.query,
      pageSize: input.maxResults,
      fields: "files(id, name, mimeType, createdTime)",
    });

    const files = (res.data.files ?? []).map((f) => ({
      fileId: f.id ?? "",
      name: f.name ?? "",
      mimeType: f.mimeType ?? "",
      createdTime: f.createdTime ?? "",
    }));

    return {
      files,
      resultCount: files.length,
    };
  },
});
