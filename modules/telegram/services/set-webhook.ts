import { tool } from "@buildee/framework";
import { z } from "zod";
import { createApi } from "../telegram-client.js";

/**
 * Register a webhook URL with the Telegram Bot API using grammY.
 * Automatically includes the configured webhook secret as the secret_token parameter.
 * Exposed as API + MCP tool.
 */
export const setWebhook = tool({
  name: "set_telegram_webhook",
  description:
    "Register or update the webhook URL for the Telegram bot with optional allowed update types",
  route: { method: "POST", path: "/telegram/set-webhook" },
  input: z.object({
    url: z.string().url(),
    allowed_updates: z.array(z.string()).optional(),
  }),
  output: z.object({
    success: z.boolean(),
    url: z.string(),
  }),
  handler: async (input, ctx) => {
    const api = createApi(ctx.env as Record<string, string>);
    const secret = (ctx.env as Record<string, string>).TELEGRAM_WEBHOOK_SECRET;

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
