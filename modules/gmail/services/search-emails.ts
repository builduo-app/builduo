import { defineService } from "@buildee/framework";
import { z } from "zod";

/**
 * Search emails using Gmail query syntax.
 * Exposed as API + MCP tool.
 */
export const searchEmails = defineService({
  inputSchema: z.object({
    query: z.string().min(1),
    maxResults: z.number().min(1).max(100).optional().default(10),
  }),
  outputSchema: z.object({
    messages: z.array(
      z.object({
        messageId: z.string(),
        threadId: z.string(),
        snippet: z.string(),
      })
    ),
    resultCount: z.number(),
  }),
  exposure: {
    api: {
      path: "/api/gmail/search",
      method: "POST",
      description: "Search emails using Gmail query syntax",
      tags: ["gmail"],
      auth: true,
      permission: "gmail:read",
    },
    mcp: {
      name: "search_gmail",
      description: "Search Gmail emails using query syntax",
    },
  },
  handler: async (ctx, input) => {
    const { google } = await import("googleapis");

    const keyBase64 = (ctx.env as Record<string, string>).GOOGLE_SERVICE_ACCOUNT_KEY;
    const credentials = JSON.parse(atob(keyBase64));

    const auth = new google.auth.GoogleAuth({
      credentials,
      scopes: ["https://www.googleapis.com/auth/gmail.readonly"],
    });

    const gmail = google.gmail({ version: "v1", auth });
    const listRes = await gmail.users.messages.list({
      userId: "me",
      q: input.query,
      maxResults: input.maxResults,
    });

    const messageRefs = listRes.data.messages ?? [];
    const messages = await Promise.all(
      messageRefs.map(async (ref) => {
        const msg = await gmail.users.messages.get({
          userId: "me",
          id: ref.id!,
          format: "metadata",
          metadataHeaders: ["Subject"],
        });
        return {
          messageId: msg.data.id ?? "",
          threadId: msg.data.threadId ?? "",
          snippet: msg.data.snippet ?? "",
        };
      })
    );

    return {
      messages,
      resultCount: messages.length,
    };
  },
});
