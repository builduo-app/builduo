import { drizzle } from "drizzle-orm/postgres-js";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import { drizzle as drizzleD1, type DrizzleD1Database } from "drizzle-orm/d1";
import type { ModuleRegistry } from "./registry.js";

/**
 * The app declares its database here. Postgres is the default; an app on Cloudflare D1 (SQLite,
 * self-hosted only) says so once, and ctx.db is typed for D1 and ctx.vectors is unavailable:
 *
 *   declare module "@builduo/framework" { interface Register { database: "d1" } }
 */
// eslint-disable-next-line @typescript-eslint/no-empty-object-type
export interface Register {}

/** The app's database kind, from Register: "postgres" (default) or "d1". */
export type AppDatabase = Register extends { database: infer D } ? D : "postgres";

/** Drizzle on Postgres (postgres-js; PGlite on Node behaves the same). */
export type PostgresClient = PostgresJsDatabase<Record<string, unknown>>;
/** Drizzle on Cloudflare D1. */
export type D1Client = DrizzleD1Database<Record<string, unknown>>;

/** ctx.db's type: Postgres, or D1 when the app declares it (Register). */
export type DrizzleClient = AppDatabase extends "d1" ? D1Client : PostgresClient;

/** The D1 binding the framework reads for ctx.db when there's no Postgres. */
export const D1_BINDING = "DB";

const d1Clients = new WeakSet<object>();

/** Whether `value` is a D1 database binding. */
export function isD1Binding(value: unknown): value is D1Database {
  const v = value as Record<string, unknown> | null;
  return !!v && typeof v === "object" && typeof v.prepare === "function" && typeof v.batch === "function" && typeof v.exec === "function";
}

/** Drizzle over a D1 binding. */
export function createD1Client(binding: D1Database): D1Client {
  const db = drizzleD1(binding);
  d1Clients.add(db);
  return db;
}

/** Whether a client came from createD1Client (ctx.vectors needs Postgres). */
export function isD1Client(db: unknown): boolean {
  return !!db && typeof db === "object" && d1Clients.has(db);
}

/**
 * ctx.db from the env: Postgres when there's a connection string (HYPERDRIVE or DATABASE_URL),
 * else D1 when there's a D1 binding named DB, else null.
 */
export function databaseFromEnv(env: Record<string, unknown>): PostgresClient | D1Client | null {
  if (databaseUrl(env)) return createDrizzleClient(env as never) as PostgresClient;
  if (isD1Binding(env[D1_BINDING])) return createD1Client(env[D1_BINDING]);
  return null;
}

/**
 * The app's Postgres connection string: a Cloudflare Hyperdrive binding named HYPERDRIVE (self-hosted
 * with `builduo self-host --db-connection hyperdrive`), else DATABASE_URL. Null without either.
 */
export function databaseUrl(env: Record<string, unknown>): string | null {
  const hyperdrive = env.HYPERDRIVE as { connectionString?: unknown } | undefined;
  if (hyperdrive && typeof hyperdrive.connectionString === "string" && hyperdrive.connectionString) return hyperdrive.connectionString;
  return typeof env.DATABASE_URL === "string" && env.DATABASE_URL ? env.DATABASE_URL : null;
}

/**
 * Create a typed Drizzle client from the app's connection string (Hyperdrive or DATABASE_URL, see
 * databaseUrl). Uses drizzle-orm/postgres-js under the hood.
 */
export function createDrizzleClient(env: { DATABASE_URL?: string; HYPERDRIVE?: { connectionString: string } }): PostgresClient {
  const url = databaseUrl(env as Record<string, unknown>);
  if (!url) throw new Error("No database: set DATABASE_URL or bind Hyperdrive as HYPERDRIVE.");
  return drizzle(url);
}

/**
 * Aggregate all module Drizzle schema files into a single config object.
 * Calls `registry.getDrizzleSchemas()` and merges all module schemas
 * into a flat record suitable for passing to the Drizzle client.
 */
export function aggregateSchemas(
  registry: ModuleRegistry,
): Record<string, unknown> {
  const moduleSchemas = registry.getDrizzleSchemas();
  const merged: Record<string, unknown> = {};

  for (const moduleName of Object.keys(moduleSchemas)) {
    const schemas = moduleSchemas[moduleName] as Record<string, unknown>;
    if (schemas && typeof schemas === "object") {
      Object.assign(merged, schemas);
    }
  }

  return merged;
}
