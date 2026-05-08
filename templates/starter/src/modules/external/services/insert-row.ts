import { z } from "zod";
import { sql } from "drizzle-orm";
import { ServiceError } from "@buildee/framework";
import type { ServiceDefinition } from "@buildee/framework";

const inputSchema = z.object({
  table: z.string().min(1).max(128),
  data: z.record(z.unknown()),
});

const outputSchema = z.object({
  row: z.record(z.unknown()),
});

/**
 * Insert a row into any table — POST /api/external/db/insert
 * Returns the inserted row via RETURNING *.
 */
export const insertRow: ServiceDefinition<typeof inputSchema, typeof outputSchema> = {
  inputSchema,
  outputSchema,
  exposure: {
    api: {
      path: "/api/external/db/insert",
      method: "POST",
      description: "Insert a row into a database table",
      tags: ["external-db"],
      auth: false,
    },
  },
  handler: async (ctx, input) => {
    validateTableName(input.table);

    const columns: string[] = [];
    const valuePlaceholders: string[] = [];

    for (const [col, val] of Object.entries(input.data)) {
      validateColumnName(col);
      columns.push(`"${col}"`);
      valuePlaceholders.push(escapeValue(val));
    }

    if (columns.length === 0) {
      throw new ServiceError("VALIDATION_ERROR", "No data provided", 400);
    }

    const query = `INSERT INTO "${input.table}" (${columns.join(", ")}) VALUES (${valuePlaceholders.join(", ")}) RETURNING *`;

    try {
      const result = await (ctx.db as any).execute(sql.raw(query));
      const rows = Array.isArray(result) ? result : (result.rows ?? []);

      return { row: rows[0] ?? {} };
    } catch (err: any) {
      if (err?.message?.includes("does not exist")) {
        throw new ServiceError("NOT_FOUND", `Table "${input.table}" not found`, 404);
      }
      if (err?.code === "23505" || err?.message?.includes("unique") || err?.message?.includes("duplicate")) {
        throw new ServiceError("CONFLICT", "Duplicate key violation", 409);
      }
      throw err;
    }
  },
};

// ── Helpers ─────────────────────────────────────────────────────────

const SAFE_IDENTIFIER = /^[a-zA-Z_][a-zA-Z0-9_]*$/;

function validateTableName(name: string): void {
  if (!SAFE_IDENTIFIER.test(name)) {
    throw new ServiceError("VALIDATION_ERROR", `Invalid table name: "${name}"`, 400);
  }
}

function validateColumnName(name: string): void {
  if (!SAFE_IDENTIFIER.test(name)) {
    throw new ServiceError("VALIDATION_ERROR", `Invalid column name: "${name}"`, 400);
  }
}

function escapeValue(val: unknown): string {
  if (val === null || val === undefined) return "NULL";
  if (typeof val === "number") return String(val);
  if (typeof val === "boolean") return val ? "TRUE" : "FALSE";
  const str = String(val).replace(/'/g, "''");
  return `'${str}'`;
}
