import { defineService } from "@buildee/framework";
import { z } from "zod";
import { createApi } from "../telegram-client.js";

/**
 * Register a webhook URL with the Telegram Bot API using grammY.
 * Automatically includes the configured webhook secret as the secret_token parameter.
 * Exposed as API + MCP tool.
 */
export const setWebhook = defineService({
  inputSchema: z.object({
    url: z.string().url(),
    allowed_updates: z.array(z.string()).optional(),
  }),
  outputSchema: z.object({
    success: z.boolean(),
    url: z.string(),
  }),
  exposure: {
    api: {
      path: "/api/telegram/set-webhook",
      method: "POST",
      description: "Register a webhook URL with the Telegram Bot API",
      tags: ["telegram"],
      auth: true,
      permission: "telegram:admin",
    },
    mcp: {
      name: "set_telegram_webhook",
      description:
        "Register or update the webhook URL for the Telegram bot with optional allowed update types",
    },
  },
  handler: async (ctx, input) => {
    const api = createApi(ctx.env as unknown as Record<string, unknown>);
    const secret = (ctx.env as unknown as Record<string, unknown>).TELEGRAM_WEBHOOK_SECRET as string;

    await api.setWebhook(input.url, {
      secret_token: secret,
      allowed_updates: input.allowed_updates,
    });

    return {
      success: true,
      url: input.url,
    };
  },
});
