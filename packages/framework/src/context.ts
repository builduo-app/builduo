import type { Secrets, ServiceContext } from "./types.js";
import type { DrizzleClient } from "./database.js";
import { createIntegrationsClient, type IntegrationsEnv } from "./integrations.js";
import { gatewaySecrets } from "./gateway-auth.js";
import { signJob } from "./gateway-contract.js";
import { createNotifier } from "./notify.js";
import { createPgVectors, createR2Storage, createWorkersAiClient } from "./building-blocks.js";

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
  /**
   * WfP mode: `v1=<hmac>` over scriptName, handler and payload with the app's gateway secret.
   * The queue is shared by every app; the receiving app checks this against its own worker name.
   */
  signature?: string;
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
    tenant?: { id: string };
  },
): ServiceContext {
  // The project's connected accounts (D29), from worker secrets; independent of the caller
  const oomol = createIntegrationsClient(env as unknown as IntegrationsEnv);

  const context: ServiceContext = {
    db: null as unknown as DrizzleClient, // replaced by the getter below
    secrets: createSecrets(env as unknown as Record<string, unknown>),
    storage: createR2Storage(env.R2_BUCKET),
    ai: createWorkersAiClient(env.AI),
    vectors: null as unknown as ServiceContext["vectors"], // set below, once ctx.db exists
    r2: env.R2_BUCKET,
    env,
    user: overrides?.user as ServiceContext["user"],
    tenant: overrides?.tenant,
    request: overrides?.request,
    oomol,
    notify: createNotifier(env as unknown as Record<string, unknown>),
    waitUntil: ctx.waitUntil.bind(ctx),
    enqueue: async <T>(queueName: string, payload: T): Promise<void> => {
      const queue = (env as unknown as Record<string, unknown>)[queueName] as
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
      const scriptName = (env as unknown as Record<string, unknown>)["WORKER_NAME"] as
        | string
        | undefined;

      const envelope: QueueEnvelope<T> = {
        ...(scriptName ? { scriptName } : {}),
        handler: queueName,
        payload,
      };
      if (scriptName) {
        const [secret] = gatewaySecrets(env as unknown as Record<string, unknown>);
        if (!secret) {
          throw new Error("Can't enqueue a job: the app's gateway secret (BUILDUO_GATEWAY_SECRET) isn't set");
        }
        envelope.signature = await signJob(secret, scriptName, queueName, payload);
      }

      await queue.send(envelope);
    },
  };

  const db = (overrides?.db ?? null) as DrizzleClient | null;
  const getDb = (): DrizzleClient => {
    if (!db) throw new MissingDatabaseError();
    return db;
  };
  Object.defineProperty(context, "db", { enumerable: true, get: getDb });
  context.vectors = createPgVectors(getDb, overrides?.tenant?.id ?? "default");
  return context;
}

/** Thrown when a tool reads `ctx.db` in an app without a database. */
export class MissingDatabaseError extends Error {
  readonly code = "NO_DATABASE";
  constructor() {
    super(
      "This tool uses ctx.db (or ctx.vectors), but the app has no database (DATABASE_URL isn't set). " +
        "On Builduo a database is added automatically when your tools use ctx.db or ctx.vectors: deploy again. " +
        "Locally, put DATABASE_URL in .dev.vars. If the tool shouldn't store data, remove the ctx.db call.",
    );
    this.name = "MissingDatabaseError";
  }
}

/**
 * Platform settings Builduo manages. They aren't secrets a tool should read: the framework uses
 * them for ctx.db, ctx.notify, ctx.oomol and the gateway check.
 */
const RESERVED_ENV = /^(BUILDUO_|JWKS_|API_TOKEN_|OPEN_CONNECTOR_)|^(DATABASE_URL|WORKER_NAME)$/;

export function createSecrets(env: Record<string, unknown>): Secrets {
  const get = (name: string): string | undefined => {
    if (RESERVED_ENV.test(name)) {
      throw new Error(`ctx.secrets: ${name} is managed by Builduo and isn't readable from tools`);
    }
    const value = env[name];
    return typeof value === "string" && value !== "" ? value : undefined;
  };
  return {
    get,
    require(name) {
      const value = get(name);
      if (value === undefined) {
        throw new Error(
          `The secret ${name} isn't set. Set it in the Builduo dashboard (project → Settings → Secrets) ` +
            `or run \`buildee secrets set ${name}\`; locally, put it in .dev.vars.`,
        );
      }
      return value;
    },
  };
}
