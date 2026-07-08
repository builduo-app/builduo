import { z } from "zod";
import { defineService } from "@buildee/framework";

/**
 * Accepts dynamic orchestrator config pushes from builduo.
 * Stores in the shared __dynamic_config__ DO instance so all user
 * sessions pick up the new config on their next message.
 */
export const updateOrchestratorConfig = defineService({
  inputSchema: z.object({
    systemPrompt: z.string().optional(),
    enabledTools: z.array(z.string()).nullable().optional(),
  }),
  outputSchema: z.object({
    ok: z.boolean(),
  }),
  exposure: {
    api: {
      path: "/api/external/orchestrator/config",
      method: "PUT",
      description: "Push dynamic orchestrator config (system prompt, enabled tools)",
      tags: ["external-orchestrator"],
    },
  },
  handler: async (ctx) => {
    const env = ctx.env as unknown as { ORCHESTRATOR: DurableObjectNamespace; [k: string]: unknown };
    const input = ctx.input;

    const configId = env.ORCHESTRATOR.idFromName("__dynamic_config__");
    const configDO = env.ORCHESTRATOR.get(configId);

    const payload: Record<string, unknown> = {};
    if (input.systemPrompt !== undefined) payload.systemPrompt = input.systemPrompt;
    if (input.enabledTools !== undefined) payload.enabledTools = input.enabledTools;

    const res = await configDO.fetch(new Request("https://orchestrator/dynamic-config", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    }));

    if (!res.ok) {
      throw new Error("Failed to update dynamic config");
    }

    return { ok: true };
  },
});
