/**
 * Central Schema Barrel
 *
 * Re-exports all module schemas so drizzle-kit can discover them
 * from a single entry point. When you add a new module with DB tables,
 * add a re-export line here.
 */
export * from "./auth-schema.js";
export * from "./oc-tokens-schema.js";
export * from "../modules/rbac/schemas/db.js";
