import type { ServiceContext } from "./types.js";
import type { AuthUser } from "./auth.js";
import { createIntegrationsClient } from "./integrations.js";

/**
 * The message envelope sent to the queue when running in Workers for Platforms mode.
 * The queue-consumer router uses `scriptName` and `handler` to dispatch back to the
 * correct user Worker in the dispatch namespace.
 *
 * In standalone (regular Worker) mode, messages are sent without `scriptName`
 * since the worker consumes its own queue directly.
 */
export interface QueueEnvelope<T = unknown> {
  /** The script name of this user Worker in the dispatch namespace (WfP mode only) */
  scriptName?: string;
  /** The queue binding name — used to route to the correct service handler */
  handler: string;
  /** The actual service payload */
  payload: T;
}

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
  overrides?: {
    db?: unknown;
    user?: unknown;
    request?: Request;
    dataScope?: unknown;
    ocToken?: string;
  },
): ServiceContext {
  // Build the per-user integrations client only when we have a session-verified
  // user, their provisioned token, and a configured OpenConnector URL. This is
  // the single choke point — the userId comes from the verified session, never
  // from handler code, so it cannot be forged.
  const user = overrides?.user as AuthUser | undefined;
  const ocUrl = (env as Record<string, unknown>)["OPEN_CONNECTOR_URL"] as
    | string
    | undefined;
  const oomol =
    user?.id && overrides?.ocToken && ocUrl
      ? createIntegrationsClient(
          { OPEN_CONNECTOR_URL: ocUrl },
          user.id,
          overrides.ocToken,
        )
      : undefined;

  return {
    db: overrides?.db ?? null,
    r2: env.R2_BUCKET,
    ai: env.AI,
    env,
    user: overrides?.user,
    dataScope: overrides?.dataScope as ServiceContext["dataScope"],
    request: overrides?.request,
    oomol,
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

      // ponytail: dual-mode queue dispatch. If WORKER_NAME is set we're in a WfP
      // dispatch namespace and need the envelope for the queue-consumer trampoline.
      // Otherwise we're a standalone worker consuming our own queue — no scriptName needed.
      const scriptName = (env as Record<string, unknown>)["WORKER_NAME"] as
        | string
        | undefined;

      const envelope: QueueEnvelope<T> = {
        ...(scriptName ? { scriptName } : {}),
        handler: queueName,
        payload,
      };

      await queue.send(envelope);
    },
  };
}
