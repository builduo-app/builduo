import { z } from "zod";
import { defineService } from "@buildee/framework";

/**
 * Accepts dynamic orchestrator config pushes from builduo.
 *
 * Writes config to the __dynamic_config__ agent instance. The worker's
 * /agents/configure/:userId endpoint reads this before pushing config
 * to user agent instances.
 *
 * ponytail: shared config via a well-known DO instance. Upgrade path:
 * use a KV namespace or D1 if config needs to fan out to many agents instantly.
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
  handler: async (ctx, input) => {
    const env = ctx.env as unknown as { ORCHESTRATOR: DurableObjectNamespace; [k: string]: unknown };

    // Write to the shared config instance via RPC
    const configId = env.ORCHESTRATOR.idFromName("__dynamic_config__");
    const stub = env.ORCHESTRATOR.get(configId) as any;

    const update: Record<string, unknown> = {};
    if (input.systemPrompt !== undefined) update.systemPrompt = input.systemPrompt;
    if (input.enabledTools !== undefined) update.enabledTools = input.enabledTools;

    await stub.updateConfig(update);

    return { ok: true };
  },
});
