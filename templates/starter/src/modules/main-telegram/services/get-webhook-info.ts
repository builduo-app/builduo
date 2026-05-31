import { defineService } from "@buildee/framework";
import { z } from "zod";
import { createApi } from "../telegram-client.js";

/**
 * Retrieve the current webhook configuration from the Telegram Bot API using grammY.
 * Exposed as API + MCP tool.
 */
export const getWebhookInfo = defineService({
  inputSchema: z.object({}),
  outputSchema: z.object({
    url: z.string(),
    pending_update_count: z.number(),
    last_error_date: z.number().optional(),
    last_error_message: z.string().optional(),
  }),
  exposure: {
    api: {
      path: "/api/telegram/get-webhook-info",
      method: "POST",
      description: "Get the current webhook configuration from the Telegram Bot API",
      tags: ["telegram"],
      auth: true,
      permission: "telegram:read",
    },
    mcp: {
      name: "get_telegram_webhook_info",
      description:
        "Retrieve the current webhook URL, pending update count, and last error details",
    },
  },
  handler: async (ctx, _input) => {
    const api = createApi(ctx.env as unknown as Record<string, unknown>);
    const info = await api.getWebhookInfo();

    return {
      url: info.url,
      pending_update_count: info.pending_update_count,
      last_error_date: info.last_error_date,
      last_error_message: info.last_error_message,
    };
  },
});
