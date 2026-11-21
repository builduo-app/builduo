import type { ModuleRegistry } from "./registry.js";
import type { ServiceContext } from "./types.js";
import { gatewaySecrets } from "./gateway-auth.js";
import { JOB_SIGNATURE_HEADER, verifyJob } from "./gateway-contract.js";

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
   * Run a named queue-service handler with a pre-built context.
   *
   * Shared core for both the internal `/__jobs` dispatch (context built from
   * env, user-less) and the external `/api/external/run-job` route (context
   * built from the JWKS user via `contextFromHono`, so `ctx.user`/`ctx.oomol`
   * resolve). Never throws — maps outcomes to `{ ok, status, error? }`.
   *
   * @returns 200 on success, 404 if no service is registered for the queue
   *          name, 500 if the handler throws (with the error message).
   */
  async runJob(
    queueName: string,
    payload: unknown,
    serviceCtx: ServiceContext,
  ): Promise<{ ok: boolean; status: number; error?: string }> {
    const services = this.registry.getQueueServices();
    const service = services.find((s) => s.exposure.queue?.name === queueName);

    if (!service) {
      console.error(
        `[QueueWorker] No service registered for queue "${queueName}" at ${new Date().toISOString()}`,
      );
      return { ok: false, status: 404, error: `No handler for queue "${queueName}"` };
    }

    try {
      await service.handler(serviceCtx, payload);
      return { ok: true, status: 200 };
    } catch (err) {
      const errorMessage = err instanceof Error ? err.message : String(err);
      const stack = err instanceof Error ? err.stack : undefined;

      console.error(
        `[QueueWorker] Error in dispatched job "${queueName}" at ${new Date().toISOString()}: ${errorMessage}`,
        ...(stack ? [stack] : []),
      );

      return { ok: false, status: 500, error: errorMessage };
    }
  }

  /**
   * Handle a dispatched job request from the queue-consumer router.
   *
   * The queue-consumer router sends a POST to /__jobs with:
   *   { handler: "<queue-binding-name>", payload: <original-payload> }
   *
   * Builds a user-less context (from env) and delegates to `runJob()`.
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

    // Only jobs this app enqueued itself: the queue is shared by every app, and the signature
    // binds the job to this worker's name and this app's secret.
    const envRecord = env as unknown as Record<string, unknown>;
    const ownName = typeof envRecord["WORKER_NAME"] === "string" ? (envRecord["WORKER_NAME"] as string) : "";
    const signed = await verifyJob(
      request.headers.get(JOB_SIGNATURE_HEADER),
      ownName,
      queueName,
      payload,
      gatewaySecrets(envRecord),
    );
    if (!signed) {
      return new Response(
        JSON.stringify({ error: "UNAUTHORIZED", message: "Job signature missing or invalid" }),
        { status: 401, headers: { "Content-Type": "application/json" } },
      );
    }

    if (!queueName) {
      return new Response(
        JSON.stringify({ error: "MISSING_HANDLER", message: "handler field is required" }),
        { status: 400, headers: { "Content-Type": "application/json" } },
      );
    }

    const serviceCtx = this.createContext(env, ctx);
    const result = await this.runJob(queueName, payload, serviceCtx);

    if (result.ok) {
      return new Response(
        JSON.stringify({ success: true }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }

    const errorCode = result.status === 404 ? "NOT_FOUND" : "HANDLER_ERROR";
    return new Response(
      JSON.stringify({ error: errorCode, message: result.error }),
      { status: result.status, headers: { "Content-Type": "application/json" } },
    );
  }
}
