/**
 * Where a Builduo app runs, and whether it is connected to Builduo (plan 4.2, D34).
 *
 * Builduo is the open framework; Builduo is one place to host it. Everything that talks to
 * Builduo sits behind one switch, off unless turned on:
 *
 *   - `/api/external/*`, Builduo's admin channel (health, tool list, scheduled runs);
 *   - trust in Builduo-signed JWTs and Builduo API tokens on API routes (JWKS);
 *   - `ctx.oomol`, the OpenConnector client built from the project's token secrets (D29);
 *   - `ctx.notify` through Builduo's mail sender.
 *
 * Builduo turns it on for the apps it hosts by setting `BUILDUO_CONNECTED=true`; an app can also
 * force it with `features.builduo`. Gateway header verification on /mcp is not part of the
 * switch: it is the identity contract whether Builduo's gateway or the open-source one signs.
 *
 * A runtime other than Cloudflare Workers (`@builduo/node`) passes its own building blocks in
 * the env under `BUILDUO_PLATFORM`; the framework uses them instead of Cloudflare bindings.
 */
import type { AiClient, Storage, Vectors } from "./building-blocks.js";
import type { DrizzleClient, PostgresClient } from "./database.js";
import type { Notify } from "./notify.js";
import type { ConnectionsBackend } from "./connections.js";

/** The env var Builduo sets on the apps it hosts. */
export const BUILDUO_CONNECTED_ENV = "BUILDUO_CONNECTED";

/** Whether this app talks to Builduo. `features.builduo`, when set, wins over the env var. */
export function isBuilduoConnected(env: unknown, features?: { builduo?: boolean }): boolean {
  if (typeof features?.builduo === "boolean") return features.builduo;
  const value = (env as Record<string, unknown> | undefined)?.[BUILDUO_CONNECTED_ENV];
  if (value === true) return true;
  return typeof value === "string" && /^(1|true|yes|on)$/i.test(value.trim());
}

/** The env key a non-Cloudflare runtime puts its building blocks under. */
export const PLATFORM_ENV_KEY = "BUILDUO_PLATFORM";

/**
 * Building blocks supplied by the runtime. Each one left out falls back to the Cloudflare
 * implementation (R2, Workers AI, pgvector, queue bindings, DATABASE_URL).
 */
export interface BuilduoPlatform {
  /** The database for one request (or job); null when the app has none. */
  db?: () => DrizzleClient | null;
  storage?: Storage;
  ai?: AiClient;
  /** Vector search over `getDb` (ctx.db's getter), in `namespace` by default. */
  vectors?: (getDb: () => PostgresClient, namespace: string) => Vectors;
  /** Deliver a job to the app's queue handler `queueName`. */
  enqueue?: (queueName: string, payload: unknown) => Promise<void>;
  /** ctx.notify when the app isn't connected to Builduo. */
  notify?: Notify;
  /**
   * ctx.connections when the app isn't connected to Builduo: any credential broker (your own
   * OpenConnector through `openConnectorBackend`, or your own code) behind the same interface.
   */
  connections?: ConnectionsBackend;
}

export function platformOf(env: unknown): BuilduoPlatform {
  const value = (env as Record<string, unknown> | undefined)?.[PLATFORM_ENV_KEY];
  return value && typeof value === "object" ? (value as BuilduoPlatform) : {};
}
