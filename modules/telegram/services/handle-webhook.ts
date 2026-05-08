import { defineService, ServiceError } from "@buildee/framework";
import { z } from "zod";
import { webhookCallback } from "grammy";
import { createBot } from "../telegram-client.js";

/**
 * Receive and validate incoming Telegram webhook updates using grammY.
 * Exposed as a public API endpoint (auth: false) — Telegram servers
 * must be able to reach it without authentication.
 * The handler validates the secret token header instead.
 *
 * The grammY Bot instance processes the update internally. You can
 * register command/message handlers on the bot in telegram-client.ts
 * or extend this service to attach handlers before processing.
 */
export const handleWebhook = defineService({
  inputSchema: z
    .object({
      update_id: z.number(),
      message: z
        .object({
          message_id: z.number(),
          chat: z.object({
            id: z.number(),
            type: z.string(),
          }),
          text: z.string().optional(),
          date: z.number(),
          from: z
            .object({
              id: z.number(),
              is_bot: z.boolean(),
              first_name: z.string(),
            })
            .optional(),
        })
        .optional(),
    })
    .passthrough(),
  outputSchema: z.object({
    success: z.boolean(),
    updateId: z.number(),
  }),
  exposure: {
    api: {
      path: "/api/telegram/webhook",
      method: "POST",
      description: "Receive Telegram webhook updates",
      tags: ["telegram"],
      auth: false,
    },
  },
  handler: async (ctx, input) => {
    const secret = (ctx.env as Record<string, string>).TELEGRAM_WEBHOOK_SECRET;
    const headerValue = ctx.request?.headers.get(
      "X-Telegram-Bot-Api-Secret-Token",
    );

    if (!headerValue || headerValue !== secret) {
      throw new ServiceError(
        "UNAUTHORIZED",
        "Invalid or missing webhook secret token",
        401,
      );
    }

    // Create a grammY bot instance and process the update.
    // Register your bot command/message handlers here or in a shared setup.
    const bot = createBot(ctx.env as Record<string, string>);

    // Process the update through grammY's middleware stack.
    // This allows you to use bot.on(), bot.command(), etc.
    await bot.handleUpdate(input as any);

    return { success: true, updateId: input.update_id };
  },
});
