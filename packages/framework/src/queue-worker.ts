import type { ModuleRegistry } from "./registry.js";
import type { ServiceContext } from "./types.js";

/**
 * Handles Cloudflare Queue messages by routing each batch
 * to the correct queue-registered service handler based on queue name.
 *
 * Also provides `handleJobRequest()` for processing dispatched job
 * requests from the queue-consumer router (Workers for Platforms pattern).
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
   * Handle a batch of queue messages (direct consumer mode).
   *
   * Supports two message shapes:
   * - Envelope from ctx.enqueue(): `{ handler, payload, scriptName? }`
   *   Routes by `handler` field to the matching service.
   * - Raw payload (no envelope): routes by `batch.queue` name.
   *
   * ponytail: envelope detection is a simple duck-type check on `handler` + `payload` keys.
   */
  async handleQueue(
    batch: MessageBatch,
    env: CloudflareBindings,
    ctx: ExecutionContext,
  ): Promise<void> {
    const services = this.registry.getQueueServices();

    for (const message of batch.messages) {
      const body = message.body as Record<string, unknown> | undefined;

      // Detect envelope shape: { handler: string, payload: unknown }
      const isEnvelope =
        body !== null &&
        typeof body === "object" &&
        typeof (body as any).handler === "string" &&
        "payload" in (body as any);

      const queueName = isEnvelope ? (body as any).handler as string : batch.queue;
      const payload = isEnvelope ? (body as any).payload : body;

      const service = services.find((s) => s.exposure.queue?.name === queueName);

      if (!service) {
        console.error(
          `[QueueWorker] No service registered for queue "${queueName}" at ${new Date().toISOString()}`,
        );
        message.ack(); // ack to avoid infinite retry on misconfigured messages
        continue;
      }

      const serviceName =
        service.exposure.queue?.name
        ?? service.exposure.mcp?.name
        ?? "unknown";

      try {
        const serviceCtx = this.createContext(env, ctx);
        await service.handler(serviceCtx, payload);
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

  /**
   * Handle a dispatched job request from the queue-consumer router.
   *
   * The queue-consumer router sends a POST to /__jobs with:
   *   { handler: "<queue-binding-name>", payload: <original-payload> }
   *
   * This method looks up the service registered for that queue name
   * and invokes its handler with the payload.
   *
   * @returns A Response — 200 on success, 404 if no handler, 500 on error.
   */
  async handleJobRequest(
    request: Request,
    env: CloudflareBindings,
    ctx: ExecutionContext,
  ): Promise<Response> {
    let body: { handler: string; payload: unknown };

    try {
      body = await request.json() as { handler: string; payload: unknown };
    } catch {
      return new Response(
        JSON.stringify({ error: "INVALID_BODY", message: "Expected JSON with handler and payload" }),
        { status: 400, headers: { "Content-Type": "application/json" } },
      );
    }

    const { handler: queueName, payload } = body;

    if (!queueName) {
      return new Response(
        JSON.stringify({ error: "MISSING_HANDLER", message: "handler field is required" }),
        { status: 400, headers: { "Content-Type": "application/json" } },
      );
    }

    const services = this.registry.getQueueServices();
    const service = services.find((s) => s.exposure.queue?.name === queueName);

    if (!service) {
      console.error(
        `[QueueWorker] No service registered for queue "${queueName}" at ${new Date().toISOString()}`,
      );
      return new Response(
        JSON.stringify({ error: "NOT_FOUND", message: `No handler for queue "${queueName}"` }),
        { status: 404, headers: { "Content-Type": "application/json" } },
      );
    }

    try {
      const serviceCtx = this.createContext(env, ctx);
      await service.handler(serviceCtx, payload);
      return new Response(
        JSON.stringify({ success: true }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    } catch (err) {
      const errorMessage = err instanceof Error ? err.message : String(err);
      const stack = err instanceof Error ? err.stack : undefined;

      console.error(
        `[QueueWorker] Error in dispatched job "${queueName}" at ${new Date().toISOString()}: ${errorMessage}`,
        ...(stack ? [stack] : []),
      );

      return new Response(
        JSON.stringify({ error: "HANDLER_ERROR", message: errorMessage }),
        { status: 500, headers: { "Content-Type": "application/json" } },
      );
    }
  }
}
