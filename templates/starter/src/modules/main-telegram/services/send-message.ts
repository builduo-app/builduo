import { defineService } from "@buildee/framework";
import { z } from "zod";
import { createApi } from "../telegram-client.js";

/**
 * Send a text message to a Telegram chat using grammY.
 * Exposed as API + MCP tool.
 */
export const sendMessage = defineService({
  inputSchema: z.object({
    chat_id: z.union([z.number(), z.string()]),
    text: z.string().min(1),
    parse_mode: z.enum(["Markdown", "MarkdownV2", "HTML"]).optional(),
    reply_to_message_id: z.number().optional(),
  }),
  outputSchema: z.object({
    message_id: z.number(),
    chat_id: z.number(),
  }),
  exposure: {
    api: {
      path: "/api/telegram/send-message",
      method: "POST",
      description: "Send a text message to a Telegram chat",
      tags: ["telegram"],
      auth: true,
      permission: "telegram:write",
    },
    mcp: {
      name: "send_telegram_message",
      description:
        "Send a text message to a Telegram chat with optional parse mode and reply",
    },
  },
  handler: async (ctx, input) => {
    const api = createApi(ctx.env as unknown as Record<string, unknown>);

    const result = await api.sendMessage(input.chat_id, input.text, {
      parse_mode: input.parse_mode,
      reply_parameters: input.reply_to_message_id
        ? { message_id: input.reply_to_message_id }
        : undefined,
    });

    return {
      message_id: result.message_id,
      chat_id: result.chat.id,
    };
  },
});
