import { defineService } from "@buildee/framework";
import { z } from "zod";

/**
 * Create a new Google Docs document.
 * Exposed as API + MCP tool.
 */
export const createDoc = defineService({
  inputSchema: z.object({
    title: z.string().min(1),
  }),
  outputSchema: z.object({
    documentId: z.string(),
    title: z.string(),
  }),
  exposure: {
    api: {
      path: "/api/google-docs/create",
      method: "POST",
      description: "Create a new Google Docs document",
      tags: ["google-docs"],
      auth: true,
      permission: "google-docs:write",
    },
    mcp: {
      name: "create_google_doc",
      description: "Create a new Google Docs document with the given title",
    },
  },
  handler: async (ctx, input) => {
    const { google } = await import("googleapis");

    const keyBase64 = (ctx.env as Record<string, string>).GOOGLE_SERVICE_ACCOUNT_KEY;
    const credentials = JSON.parse(atob(keyBase64));

    const auth = new google.auth.GoogleAuth({
      credentials,
      scopes: ["https://www.googleapis.com/auth/documents"],
    });

    const docs = google.docs({ version: "v1", auth });
    const res = await docs.documents.create({
      requestBody: { title: input.title },
    });

    return {
      documentId: res.data.documentId ?? "",
      title: res.data.title ?? input.title,
    };
  },
});
