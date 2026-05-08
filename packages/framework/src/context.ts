import type { ServiceContext } from "./types.js";

/**
 * Create a fully-populated ServiceContext from Cloudflare env bindings
 * and execution context.
 *
 * The `db` field is set to `null` here — the database layer will
 * populate it at integration time (see database.ts).
 */
export function createServiceContext(
  env: CloudflareBindings,
  ctx: ExecutionContext,
  overrides?: { db?: unknown; user?: unknown; request?: Request },
): ServiceContext {
  return {
    db: overrides?.db ?? null,
    r2: env.R2_BUCKET,
    ai: env.AI,
    env,
    user: overrides?.user,
    request: overrides?.request,
    waitUntil: ctx.waitUntil.bind(ctx),
    enqueue: async <T>(queueName: string, payload: T): Promise<void> => {
      const queue = (env as Record<string, unknown>)[queueName] as
        | Queue
        | undefined;
      if (!queue) {
        throw new Error(
          `Queue binding "${queueName}" not found in environment`,
        );
      }
      await queue.send(payload);
    },
  };
}
