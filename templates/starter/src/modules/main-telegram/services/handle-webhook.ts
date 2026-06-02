import { defineService, ServiceError, ModuleRegistry, buildToolDefinitions } from "@buildee/framework";
import { z } from "zod";
import { createApi } from "../telegram-client.js";
import appConfig from "../../../app.config.js";

/**
 * Receive and validate incoming Telegram webhook updates.
 * Exposed as a public API endpoint (auth: false) — Telegram servers
 * must be able to reach it without authentication.
 * The handler validates the secret token header instead.
 *
 * When a text message is received, it is forwarded to the AI Orchestrator
 * Durable Object. The orchestrator processes the message (including any
 * tool calls) and the final response is sent back to the Telegram chat.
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
    const env = ctx.env as unknown as Record<string, unknown> & CloudflareBindings;
    const secret = env.TELEGRAM_WEBHOOK_SECRET;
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

    const message = input.message;

    // If there's a text message, forward it to the orchestrator
    if (message?.text) {
      const chatId = message.chat.id;
      const userText = message.text;

      try {
        const response = await chatWithOrchestrator(env, chatId, userText);

        // Send the orchestrator's response back to the Telegram chat
        const api = createApi(env);
        await api.sendMessage(chatId, response, {
          reply_parameters: { message_id: message.message_id },
        });
      } catch (err) {
        console.error("[telegram-webhook] Orchestrator error:", err);

        // Send a fallback error message to the user
        const api = createApi(env);
        await api.sendMessage(
          chatId,
          "Sorry, I encountered an error processing your message. Please try again.",
          { reply_parameters: { message_id: message.message_id } },
        );
      }
    }

    return { success: true, updateId: input.update_id };
  },
});

// ── Orchestrator Integration ────────────────────────────────────────

/**
 * Track which orchestrator instances have been configured to avoid
 * redundant configuration calls within the same Worker invocation.
 */
const configuredChats = new Set<string>();

/**
 * Forward a user message to the AI Orchestrator DO and collect the response.
 *
 * Uses a per-chat Durable Object instance so each Telegram chat maintains
 * its own conversation history with the AI.
 */
async function chatWithOrchestrator(
  env: CloudflareBindings,
  chatId: number,
  userMessage: string,
): Promise<string> {
  const orchestratorNs = (env as any).ORCHESTRATOR as DurableObjectNamespace;

  // Each Telegram chat gets its own orchestrator instance for conversation isolation
  const doId = orchestratorNs.idFromName(`telegram-chat-${chatId}`);
  const stub = orchestratorNs.get(doId);

  // Ensure the orchestrator is configured with tools and settings
  const chatKey = `telegram-chat-${chatId}`;
  if (!configuredChats.has(chatKey)) {
    const registry = new ModuleRegistry();
    for (const mod of appConfig.modules) {
      registry.register(mod);
    }

    const tools = buildToolDefinitions(registry.getMcpServices());

    await stub.fetch(
      new Request("https://orchestrator/configure", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          tools,
          config: {
            systemPrompt: [
              appConfig.orchestrator.systemPrompt,
              "",
              "You are chatting with a user via Telegram.",
              "Keep responses concise and well-formatted for mobile reading.",
              "Use plain text — avoid Markdown unless the user asks for it.",
            ].join("\n"),
            model: appConfig.orchestrator.model,
            maxToolRounds: appConfig.orchestrator.maxToolRounds,
          },
        }),
      }),
    );

    configuredChats.add(chatKey);
  }

  // Send the message via the HTTP chat endpoint
  const response = await stub.fetch(
    new Request("https://orchestrator/chat", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ content: userMessage, userId: String(chatId) }),
    }),
  );

  if (!response.ok) {
    const errorBody = await response.text();
    throw new Error(`Orchestrator returned ${response.status}: ${errorBody}`);
  }

  const result = (await response.json()) as { content?: string; error?: string };

  if (result.error) {
    throw new Error(result.error);
  }

  return result.content ?? "I processed your request but have no response to share.";
}
