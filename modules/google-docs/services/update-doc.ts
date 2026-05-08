import { defineService } from "@buildee/framework";
import { z } from "zod";

/**
 * Append text to the end of a Google Docs document.
 * Exposed as API + MCP tool.
 */
export const updateDoc = defineService({
  inputSchema: z.object({
    documentId: z.string().min(1),
    text: z.string().min(1),
  }),
  outputSchema: z.object({
    documentId: z.string(),
    updatedAt: z.string(),
  }),
  exposure: {
    api: {
      path: "/api/google-docs/update",
      method: "POST",
      description: "Append text to the end of a Google Docs document",
      tags: ["google-docs"],
      auth: true,
      permission: "google-docs:write",
    },
    mcp: {
      name: "update_google_doc",
      description: "Insert text at the end of a Google Docs document",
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

    // Get the document to determine the end index
    const doc = await docs.documents.get({ documentId: input.documentId });
    const content = doc.data.body?.content ?? [];
    const lastElement = content[content.length - 1];
    const endIndex = (lastElement?.endIndex ?? 2) - 1;

    await docs.documents.batchUpdate({
      documentId: input.documentId,
      requestBody: {
        requests: [
          {
            insertText: {
              location: { index: endIndex },
              text: input.text,
            },
          },
        ],
      },
    });

    return {
      documentId: input.documentId,
      updatedAt: new Date().toISOString(),
    };
  },
});
