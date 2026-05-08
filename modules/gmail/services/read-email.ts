import { defineService } from "@buildee/framework";
import { z } from "zod";

/**
 * Read a specific email by message ID.
 * Exposed as API + MCP tool.
 */
export const readEmail = defineService({
  inputSchema: z.object({
    messageId: z.string().min(1),
  }),
  outputSchema: z.object({
    messageId: z.string(),
    threadId: z.string(),
    subject: z.string(),
    from: z.string(),
    date: z.string(),
    snippet: z.string(),
    body: z.string(),
  }),
  exposure: {
    api: {
      path: "/api/gmail/read",
      method: "POST",
      description: "Read a specific email by message ID",
      tags: ["gmail"],
      auth: true,
      permission: "gmail:read",
    },
    mcp: {
      name: "read_gmail",
      description: "Read a specific Gmail email by its message ID",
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
    const res = await gmail.users.messages.get({
      userId: "me",
      id: input.messageId,
    });

    const headers = res.data.payload?.headers ?? [];
    const getHeader = (name: string) =>
      headers.find((h) => h.name?.toLowerCase() === name.toLowerCase())?.value ?? "";

    // Extract body from payload
    let body = "";
    const payload = res.data.payload;
    if (payload?.body?.data) {
      body = atob(payload.body.data.replace(/-/g, "+").replace(/_/g, "/"));
    } else if (payload?.parts) {
      const textPart = payload.parts.find((p) => p.mimeType === "text/plain");
      if (textPart?.body?.data) {
        body = atob(textPart.body.data.replace(/-/g, "+").replace(/_/g, "/"));
      }
    }

    return {
      messageId: res.data.id ?? "",
      threadId: res.data.threadId ?? "",
      subject: getHeader("Subject"),
      from: getHeader("From"),
      date: getHeader("Date"),
      snippet: res.data.snippet ?? "",
      body,
    };
  },
});
