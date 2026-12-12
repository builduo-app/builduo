import type { Secrets, ServiceContext } from "./types.js";
import { isD1Client, type DrizzleClient, type PostgresClient } from "./database.js";
import { createConnectionsFromEnv, createIntegrationsClient, type IntegrationsEnv } from "./integrations.js";
import { createConnections } from "./connections.js";
import { gatewaySecrets } from "./gateway-auth.js";
import { signJob } from "./gateway-contract.js";
import { createNotifier, NotifyError, type Notify } from "./notify.js";
import { isBuilduoConnected, platformOf } from "./platform.js";
import { createPgVectors, createR2Storage, createWorkersAiClient, unavailableVectors } from "./building-blocks.js";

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
    /** Whether the app talks to Builduo (platform.ts); defaults to the BUILDUO_CONNECTED env var. */
    builduoConnected?: boolean;
  },
): ServiceContext {
  const connected = overrides?.builduoConnected ?? isBuilduoConnected(env);
  const platform = platformOf(env);
  // The project's connected accounts (D29), from worker secrets. Services the editors set to
  // "each user's own account" (6.5) act as the caller's linked account instead.
  // Only when connected to Builduo: a self-hosted app never calls OpenConnector on its own.
  const oomol = connected
    ? createIntegrationsClient(env as unknown as IntegrationsEnv, overrides?.user as { id?: string } | undefined)
    : undefined;
  // The same accounts behind the broker-neutral interface (D36); a self-hosted app can plug in
  // its own backend through the platform hook
  const connections = connected
    ? createConnectionsFromEnv(env as unknown as IntegrationsEnv, overrides?.user as { id?: string } | undefined)
    : platform.connections
      ? createConnections(platform.connections)
      : undefined;

  const context: ServiceContext = {
    db: null as unknown as DrizzleClient, // replaced by the getter below
    secrets: createSecrets(env as unknown as Record<string, unknown>),
    storage: platform.storage ?? createR2Storage(env.R2_BUCKET),
    ai: platform.ai ?? createWorkersAiClient(env.AI),
    vectors: null as unknown as ServiceContext["vectors"], // set below, once ctx.db exists
    r2: env.R2_BUCKET,
    env,
    user: overrides?.user as ServiceContext["user"],
    tenant: overrides?.tenant,
    request: overrides?.request,
    oomol,
    connections,
    notify: connected
      ? createNotifier(env as unknown as Record<string, unknown>)
      : (platform.notify ?? notConnectedNotify),
    waitUntil: ctx.waitUntil.bind(ctx),
    enqueue: async <T>(queueName: string, payload: T): Promise<void> => {
      if (platform.enqueue) return platform.enqueue(queueName, payload);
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

  const db = (overrides?.db ?? platform.db?.() ?? null) as DrizzleClient | null;
  const getDb = (): DrizzleClient => {
    if (!db) throw new MissingDatabaseError();
    return db;
  };
  Object.defineProperty(context, "db", { enumerable: true, get: getDb });
  const namespace = overrides?.tenant?.id ?? "default";
  // Vector search needs Postgres: an app on D1 gets a ctx.vectors that says so
  const getPg = getDb as unknown as () => PostgresClient;
  (context as { vectors: unknown }).vectors = isD1Client(db)
    ? unavailableVectors()
    : platform.vectors
      ? platform.vectors(getPg, namespace)
      : createPgVectors(getPg, namespace);
  return context;
}

/** ctx.notify in an app that isn't connected to Builduo: says so without calling anyone. */
const notConnectedNotify: Notify = async () => {
  throw new NotifyError(
    "ctx.notify sends email through Builduo, and this app isn't connected to Builduo (BUILDUO_CONNECTED isn't set). " +
      "Self-hosted, send email from your tool with your own mail provider instead.",
    501,
    "NOT_CONNECTED",
  );
};

/** Thrown when a tool reads `ctx.db` in an app without a database. */
export class MissingDatabaseError extends Error {
  readonly code = "NO_DATABASE";
  constructor() {
    super(
      "This tool uses ctx.db (or ctx.vectors), but the app has no database (no DATABASE_URL, HYPERDRIVE binding or D1 binding named DB). " +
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
const RESERVED_ENV = /^(BUILDUO_|JWKS_|API_TOKEN_|OPEN_CONNECTOR_)|^(DATABASE_URL|HYPERDRIVE|WORKER_NAME|BUILDUO_PLATFORM)$/;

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
            `or run \`builduo secrets set ${name}\`; locally, put it in .dev.vars.`,
        );
      }
      return value;
    },
  };
}
