import { defineService } from "@buildee/framework";
import { z } from "zod";

/**
 * Sync tasks from an external source on a cron schedule.
 * Demonstrates scheduled (cron) exposure.
 */
export const syncTasks = defineService({
  inputSchema: z.object({}),
  outputSchema: z.object({
    synced: z.number(),
    timestamp: z.string().datetime(),
  }),
  exposure: {
    schedule: {
      cron: "*/15 * * * *", // Every 15 minutes
    },
  },
  handler: async (_ctx) => {
    // Placeholder: in production this would fetch from an external API
    // and upsert tasks into the database
    console.log("[sync-tasks] Running scheduled task sync");

    return {
      synced: 0,
      timestamp: new Date().toISOString(),
    };
  },
});
