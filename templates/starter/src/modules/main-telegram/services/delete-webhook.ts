import { defineService } from "@buildee/framework";
import { z } from "zod";
import { createApi } from "../telegram-client.js";

/**
 * Remove the webhook registration from the Telegram Bot API using grammY.
 * Supports optional drop_pending_updates to discard queued updates.
 * Exposed as API + MCP tool.
 */
export const deleteWebhook = defineService({
  inputSchema: z.object({
    drop_pending_updates: z.boolean().optional(),
  }),
  outputSchema: z.object({
    success: z.boolean(),
  }),
  exposure: {
    api: {
      path: "/api/telegram/delete-webhook",
      method: "POST",
      description: "Remove the webhook registration from the Telegram Bot API",
      tags: ["telegram"],
      auth: true,
      permission: "telegram:admin",
    },
    mcp: {
      name: "delete_telegram_webhook",
      description:
        "Remove the webhook registration with an option to drop pending updates",
    },
  },
  handler: async (ctx, input) => {
    const api = createApi(ctx.env as unknown as Record<string, unknown>);

    await api.deleteWebhook({
      drop_pending_updates: input.drop_pending_updates,
    });

    return {
      success: true,
    };
  },
});
