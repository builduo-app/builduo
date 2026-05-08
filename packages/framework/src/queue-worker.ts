import type { ModuleRegistry } from "./registry.js";
import type { ServiceContext } from "./types.js";

/**
 * Handles Cloudflare Queue messages by routing each batch
 * to the correct queue-registered service handler based on queue name.
 */
export class QueueWorker {
  constructor(
    private registry: ModuleRegistry,
    private createContext: (
      env: CloudflareBindings,
      ctx: ExecutionContext,
    ) => ServiceContext,
  ) {}

  /**
   * Handle a batch of queue messages.
   * Looks up the service registered for the batch's queue name
   * and invokes its handler for each message individually.
   */
  async handleQueue(
    batch: MessageBatch,
    env: CloudflareBindings,
    ctx: ExecutionContext,
  ): Promise<void> {
    const queueName = batch.queue;
    const services = this.registry.getQueueServices();
    const service = services.find((s) => s.exposure.queue?.name === queueName);

    if (!service) {
      console.error(
        `[QueueWorker] No service registered for queue "${queueName}" at ${new Date().toISOString()}`,
      );
      return;
    }

    const serviceName =
      service.exposure.queue?.name
      ?? service.exposure.mcp?.name
      ?? "unknown";

    for (const message of batch.messages) {
      try {
        const serviceCtx = this.createContext(env, ctx);
        await service.handler(serviceCtx, message.body);
        message.ack();
      } catch (err) {
        const errorMessage =
          err instanceof Error ? err.message : String(err);
        const stack =
          err instanceof Error ? err.stack : undefined;

        console.error(
          `[QueueWorker] Error in queue service "${serviceName}" at ${new Date().toISOString()}: ${errorMessage}`,
          ...(stack ? [stack] : []),
        );

        // Let Cloudflare Queues retry policy handle the retry
        message.retry();
      }
    }
  }
}
