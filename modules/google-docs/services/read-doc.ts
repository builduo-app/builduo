import { defineService } from "@buildee/framework";
import { z } from "zod";

/**
 * Read the content of a Google Docs document.
 * Exposed as API + MCP tool.
 */
export const readDoc = defineService({
  inputSchema: z.object({
    documentId: z.string().min(1),
  }),
  outputSchema: z.object({
    title: z.string(),
    body: z.string(),
  }),
  exposure: {
    api: {
      path: "/api/google-docs/read",
      method: "POST",
      description: "Read the content of a Google Docs document",
      tags: ["google-docs"],
      auth: true,
      permission: "google-docs:read",
    },
    mcp: {
      name: "read_google_doc",
      description: "Read the content of a Google Docs document by ID",
    },
  },
  handler: async (ctx, input) => {
    const { google } = await import("googleapis");

    const keyBase64 = (ctx.env as Record<string, string>).GOOGLE_SERVICE_ACCOUNT_KEY;
    const credentials = JSON.parse(atob(keyBase64));

    const auth = new google.auth.GoogleAuth({
      credentials,
      scopes: ["https://www.googleapis.com/auth/documents.readonly"],
    });

    const docs = google.docs({ version: "v1", auth });
    const res = await docs.documents.get({ documentId: input.documentId });

    // Extract plain text from structural elements
    let body = "";
    const content = res.data.body?.content ?? [];
    for (const element of content) {
      if (element.paragraph) {
        for (const el of element.paragraph.elements ?? []) {
          if (el.textRun?.content) {
            body += el.textRun.content;
          }
        }
      }
    }

    return {
      title: res.data.title ?? "",
      body,
    };
  },
});
