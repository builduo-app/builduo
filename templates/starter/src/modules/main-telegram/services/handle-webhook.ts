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
 * When a text message is received, it is forwarded to the OrchestratorAgent
 * via saveMessages() for a programmatic turn. The agent processes the message
 * (including tool calls) and the final response is sent back to Telegram.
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

    // If there's a text message, forward it to the orchestrator agent
    if (message?.text) {
      const chatId = message.chat.id;
      const userText = message.text;

      try {
        const response = await chatWithAgent(env, chatId, userText);

        // Send the agent's response back to the Telegram chat
        const api = createApi(env);
        await api.sendMessage(chatId, response, {
          reply_parameters: { message_id: message.message_id },
        });
      } catch (err) {
        console.error("[telegram-webhook] Agent error:", err);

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

// ── Agent Integration ───────────────────────────────────────────────

/**
 * Track which agent instances have been configured to avoid
 * redundant configuration calls within the same Worker invocation.
 */
const configuredChats = new Set<string>();

/**
 * Forward a user message to the OrchestratorAgent and collect the response.
 *
 * Uses saveMessages() for a programmatic turn — blocks until the model
 * finishes (including tool calls) and returns the assistant response text.
 *
 * Each Telegram chat gets its own agent instance for conversation isolation.
 */
async function chatWithAgent(
  env: CloudflareBindings,
  chatId: number,
  userMessage: string,
): Promise<string> {
  const orchestratorNs = (env as any).ORCHESTRATOR as DurableObjectNamespace;

  // Each Telegram chat gets its own agent instance
  const instanceName = `telegram-chat-${chatId}`;
  const doId = orchestratorNs.idFromName(instanceName);
  const stub = orchestratorNs.get(doId) as any;

  // Ensure the agent is configured with tools and settings (once per invocation)
  if (!configuredChats.has(instanceName)) {
    const registry = new ModuleRegistry();
    for (const mod of appConfig.modules) {
      registry.register(mod);
    }

    const tools = buildToolDefinitions(registry.getMcpServices());
    await stub.setToolDefinitions(tools);

    await stub.updateConfig({
      systemPrompt: [
        appConfig.orchestrator.systemPrompt,
        "",
        "You are chatting with a user via Telegram.",
        "Keep responses concise and well-formatted for mobile reading.",
        "Use plain text — avoid Markdown unless the user asks for it.",
      ].join("\n"),
      model: appConfig.orchestrator.model,
      maxToolRounds: appConfig.orchestrator.maxToolRounds,
    });

    await stub.setUserId(String(chatId));
    configuredChats.add(instanceName);
  }

  // Submit a programmatic turn — blocks until the model responds
  const responseText = await stub.chat(userMessage);
  return responseText;
}
