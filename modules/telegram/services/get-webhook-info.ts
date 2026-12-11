import { tool } from "@builduo/framework";
import { z } from "zod";
import { createApi } from "../telegram-client.js";

/**
 * Retrieve the current webhook configuration from the Telegram Bot API using grammY.
 * Exposed as API + MCP tool.
 */
export const getWebhookInfo = tool({
  name: "get_telegram_webhook_info",
  description:
    "Retrieve the current webhook URL, pending update count, and last error details",
  route: { method: "POST", path: "/telegram/get-webhook-info" },
  input: z.object({}),
  output: z.object({
    url: z.string(),
    pending_update_count: z.number(),
    last_error_date: z.number().optional(),
    last_error_message: z.string().optional(),
  }),
  handler: async (_input, ctx) => {
    const api = createApi(ctx.env as Record<string, string>);
    const info = await api.getWebhookInfo();

    return {
      url: info.url,
      pending_update_count: info.pending_update_count,
      last_error_date: info.last_error_date,
      last_error_message: info.last_error_message,
    };
  },
});
