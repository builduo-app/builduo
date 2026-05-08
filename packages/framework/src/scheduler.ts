import type { ModuleRegistry } from "./registry.js";
import type { ServiceContext } from "./types.js";

/**
 * Handles Cloudflare Cron Triggers by matching the fired cron expression
 * to registered scheduled services and invoking their handlers.
 */
export class Scheduler {
  constructor(
    private registry: ModuleRegistry,
    private createContext: (
      env: CloudflareBindings,
      ctx: ExecutionContext,
    ) => ServiceContext,
  ) {}

  /**
   * Handle a Cloudflare scheduled event.
   * Iterates all scheduled services, matches by cron expression,
   * and invokes the matching handler(s).
   */
  async handleScheduled(
    controller: ScheduledController,
    env: CloudflareBindings,
    ctx: ExecutionContext,
  ): Promise<void> {
    const services = this.registry.getScheduledServices();

    for (const service of services) {
      const cron = service.exposure.schedule?.cron;
      if (cron !== controller.cron) continue;

      try {
        const serviceCtx = this.createContext(env, ctx);
        await service.handler(serviceCtx, {});
      } catch (err) {
        const serviceName = service.exposure.mcp?.name
          ?? service.exposure.schedule?.cron
          ?? "unknown";
        const message =
          err instanceof Error ? err.message : String(err);
        const stack =
          err instanceof Error ? err.stack : undefined;

        console.error(
          `[Scheduler] Error in scheduled service "${serviceName}" at ${new Date().toISOString()}: ${message}`,
          ...(stack ? [stack] : []),
        );
      }
    }
  }
}
