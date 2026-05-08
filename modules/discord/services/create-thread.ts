import { defineService } from "@buildee/framework";
import { z } from "zod";
import { executeWebhook } from "../discord-client.js";
import { embedSchema } from "./send-message.js";

const inputSchema = z
  .object({
    thread_name: z.string().min(1),
    content: z.string().max(2000).optional(),
    username: z.string().optional(),
    embeds: z.array(embedSchema).max(10).optional(),
    applied_tags: z.array(z.string()).optional(),
  })
  .refine((data) => data.content || (data.embeds && data.embeds.length > 0), {
    message: "At least one of content or embeds is required",
  });

const outputSchema = z.object({
  message_id: z.string(),
  thread_id: z.string(),
});

/**
 * Create a new Discord forum/media-channel thread via webhook.
 * Posts an initial message with a thread_name to create the thread.
 */
export const createThread = defineService({
  inputSchema,
  outputSchema,
  exposure: {
    api: {
      path: "/api/discord/create-thread",
      method: "POST",
      description: "Create a new Discord forum thread via webhook",
      tags: ["discord"],
      auth: true,
      permission: "discord:write",
    },
    mcp: {
      name: "create_discord_thread",
      description:
        "Create a new forum or media-channel thread in Discord via webhook",
    },
  },
  handler: async (ctx, input) => {
    const body: Record<string, unknown> = {};
    body.thread_name = input.thread_name;
    if (input.content !== undefined) body.content = input.content;
    if (input.username !== undefined) body.username = input.username;
    if (input.embeds !== undefined) body.embeds = input.embeds;
    if (input.applied_tags !== undefined) body.applied_tags = input.applied_tags;

    const result = await executeWebhook(
      ctx.env as unknown as Record<string, string>,
      body,
    );

    return { message_id: result.id, thread_id: result.channel_id };
  },
});
