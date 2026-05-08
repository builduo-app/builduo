import { defineService } from "@buildee/framework";
import { z } from "zod";
import { executeWebhook } from "../discord-client.js";

export const embedSchema = z.object({
  title: z.string().optional(),
  description: z.string().optional(),
  url: z.string().optional(),
  color: z.number().int().optional(),
  footer: z
    .object({
      text: z.string(),
      icon_url: z.string().optional(),
    })
    .optional(),
  image: z.object({ url: z.string() }).optional(),
  thumbnail: z.object({ url: z.string() }).optional(),
  fields: z
    .array(
      z.object({
        name: z.string(),
        value: z.string(),
        inline: z.boolean().optional(),
      }),
    )
    .optional(),
});

const inputSchema = z
  .object({
    content: z.string().max(2000).optional(),
    username: z.string().optional(),
    avatar_url: z.string().optional(),
    embeds: z.array(embedSchema).max(10).optional(),
    thread_id: z.string().optional(),
  })
  .refine((data) => data.content || (data.embeds && data.embeds.length > 0), {
    message: "At least one of content or embeds is required",
  });

const outputSchema = z.object({
  message_id: z.string(),
});

/**
 * Send a message to a Discord channel via webhook.
 * Supports content, embeds, username/avatar overrides, and posting to existing threads.
 */
export const sendMessage = defineService({
  inputSchema,
  outputSchema,
  exposure: {
    api: {
      path: "/api/discord/send-message",
      method: "POST",
      description: "Send a message to Discord via webhook",
      tags: ["discord"],
      auth: true,
      permission: "discord:write",
    },
    mcp: {
      name: "send_discord_message",
      description: "Send a message to a Discord channel via webhook",
    },
  },
  handler: async (ctx, input) => {
    const body: Record<string, unknown> = {};
    if (input.content !== undefined) body.content = input.content;
    if (input.username !== undefined) body.username = input.username;
    if (input.avatar_url !== undefined) body.avatar_url = input.avatar_url;
    if (input.embeds !== undefined) body.embeds = input.embeds;

    const queryParams = input.thread_id
      ? { thread_id: input.thread_id }
      : undefined;

    const result = await executeWebhook(
      ctx.env as unknown as Record<string, string>,
      body,
      queryParams,
    );

    return { message_id: result.id };
  },
});
