import { defineService } from "@buildee/framework";
import { z } from "zod";

/**
 * Send an email via Gmail.
 * Exposed as API + MCP tool.
 */
export const sendEmail = defineService({
  inputSchema: z.object({
    to: z.string().min(1),
    subject: z.string().min(1),
    body: z.string().min(1),
  }),
  outputSchema: z.object({
    messageId: z.string(),
    threadId: z.string(),
  }),
  exposure: {
    api: {
      path: "/api/gmail/send",
      method: "POST",
      description: "Send an email via Gmail",
      tags: ["gmail"],
      auth: true,
      permission: "gmail:write",
    },
    mcp: {
      name: "send_gmail",
      description: "Send an email via Gmail with recipient, subject, and body",
    },
  },
  handler: async (ctx, input) => {
    const { google } = await import("googleapis");

    const keyBase64 = (ctx.env as Record<string, string>).GOOGLE_SERVICE_ACCOUNT_KEY;
    const credentials = JSON.parse(atob(keyBase64));

    const auth = new google.auth.GoogleAuth({
      credentials,
      scopes: ["https://www.googleapis.com/auth/gmail.send"],
    });

    const gmail = google.gmail({ version: "v1", auth });

    // Construct RFC 2822 message
    const messageParts = [
      `To: ${input.to}`,
      `Subject: ${input.subject}`,
      "Content-Type: text/plain; charset=utf-8",
      "",
      input.body,
    ];
    const rawMessage = messageParts.join("\r\n");

    // Base64url-encode the message
    const encoded = btoa(rawMessage)
      .replace(/\+/g, "-")
      .replace(/\//g, "_")
      .replace(/=+$/, "");

    const res = await gmail.users.messages.send({
      userId: "me",
      requestBody: { raw: encoded },
    });

    return {
      messageId: res.data.id ?? "",
      threadId: res.data.threadId ?? "",
    };
  },
});
