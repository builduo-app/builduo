import { tool } from "@buildee/framework";
import { z } from "zod";
import { createApi } from "../telegram-client.js";

/**
 * Send a text message to a Telegram chat using grammY.
 * Exposed as API + MCP tool.
 */
export const sendMessage = tool({
  name: "send_telegram_message",
  description:
    "Send a text message to a Telegram chat with optional parse mode and reply",
  route: { method: "POST", path: "/telegram/send-message" },
  input: z.object({
    chat_id: z.union([z.number(), z.string()]),
    text: z.string().min(1),
    parse_mode: z.enum(["Markdown", "MarkdownV2", "HTML"]).optional(),
    reply_to_message_id: z.number().optional(),
  }),
  output: z.object({
    message_id: z.number(),
    chat_id: z.number(),
  }),
  handler: async (input, ctx) => {
    const api = createApi(ctx.env as Record<string, string>);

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
