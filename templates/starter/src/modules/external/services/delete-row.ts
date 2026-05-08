import { z } from "zod";
import { sql } from "drizzle-orm";
import { ServiceError } from "@buildee/framework";
import type { ServiceDefinition } from "@buildee/framework";

const inputSchema = z.object({
  table: z.string().min(1).max(128),
  where: z.record(z.unknown()),
});

const outputSchema = z.object({
  count: z.number(),
});

/**
 * Delete rows from any table — POST /api/external/db/delete
 * Uses equality filters in `where`. WHERE clause is required
 * to prevent accidental full-table deletes.
 */
export const deleteRow: ServiceDefinition<typeof inputSchema, typeof outputSchema> = {
  inputSchema,
  outputSchema,
  exposure: {
    api: {
      path: "/api/external/db/delete",
      method: "POST",
      description: "Delete rows from a database table",
      tags: ["external-db"],
      auth: false,
    },
  },
  handler: async (ctx, input) => {
    validateTableName(input.table);

    const conditions: string[] = [];
    for (const [col, val] of Object.entries(input.where)) {
      validateColumnName(col);
      conditions.push(`"${col}" = ${escapeValue(val)}`);
    }

    if (conditions.length === 0) {
      throw new ServiceError("VALIDATION_ERROR", "WHERE clause is required", 400);
    }

    const query = `DELETE FROM "${input.table}" WHERE ${conditions.join(" AND ")} RETURNING *`;

    try {
      const result = await (ctx.db as any).execute(sql.raw(query));
      const rows = Array.isArray(result) ? result : (result.rows ?? []);

      return { count: rows.length };
    } catch (err: any) {
      if (err?.message?.includes("does not exist")) {
        throw new ServiceError("NOT_FOUND", `Table "${input.table}" not found`, 404);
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
