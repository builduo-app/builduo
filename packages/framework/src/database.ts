import { drizzle } from "drizzle-orm/postgres-js";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import type { ModuleRegistry } from "./registry.js";

/** Typed Drizzle client alias */
export type DrizzleClient = PostgresJsDatabase<Record<string, unknown>>;

/**
 * Create a typed Drizzle client from the DATABASE_URL environment binding.
 * Uses drizzle-orm/postgres-js under the hood.
 */
export function createDrizzleClient(env: { DATABASE_URL: string }): DrizzleClient {
  return drizzle(env.DATABASE_URL);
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
