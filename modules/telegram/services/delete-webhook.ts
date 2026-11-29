import { tool } from "@buildee/framework";
import { z } from "zod";
import { createApi } from "../telegram-client.js";

/**
 * Remove the webhook registration from the Telegram Bot API using grammY.
 * Supports optional drop_pending_updates to discard queued updates.
 * Exposed as API + MCP tool.
 */
export const deleteWebhook = tool({
  name: "delete_telegram_webhook",
  description:
    "Remove the webhook registration with an option to drop pending updates",
  route: { method: "POST", path: "/telegram/delete-webhook" },
  input: z.object({
    drop_pending_updates: z.boolean().optional(),
  }),
  output: z.object({
    success: z.boolean(),
  }),
  handler: async (input, ctx) => {
    const api = createApi(ctx.env as Record<string, string>);

    await api.deleteWebhook({
      drop_pending_updates: input.drop_pending_updates,
    });

    return {
      success: true,
    };
  },
});
