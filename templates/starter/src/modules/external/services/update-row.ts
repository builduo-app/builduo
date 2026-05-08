import { z } from "zod";
import { sql } from "drizzle-orm";
import { ServiceError } from "@buildee/framework";
import type { ServiceDefinition } from "@buildee/framework";

const inputSchema = z.object({
  table: z.string().min(1).max(128),
  where: z.record(z.unknown()),
  data: z.record(z.unknown()),
});

const outputSchema = z.object({
  rows: z.array(z.record(z.unknown())),
  count: z.number(),
});

/**
 * Update rows in any table — POST /api/external/db/update
 * Uses equality filters in `where` and sets values from `data`.
 * Returns updated rows via RETURNING *.
 */
export const updateRow: ServiceDefinition<typeof inputSchema, typeof outputSchema> = {
  inputSchema,
  outputSchema,
  exposure: {
    api: {
      path: "/api/external/db/update",
      method: "POST",
      description: "Update rows in a database table",
      tags: ["external-db"],
      auth: false,
    },
  },
  handler: async (ctx, input) => {
    validateTableName(input.table);

    // Build SET clause
    const setClauses: string[] = [];
    for (const [col, val] of Object.entries(input.data)) {
      validateColumnName(col);
      setClauses.push(`"${col}" = ${escapeValue(val)}`);
    }

    if (setClauses.length === 0) {
      throw new ServiceError("VALIDATION_ERROR", "No data provided", 400);
    }

    // Build WHERE clause (required to prevent accidental full-table updates)
    const conditions: string[] = [];
    for (const [col, val] of Object.entries(input.where)) {
      validateColumnName(col);
      conditions.push(`"${col}" = ${escapeValue(val)}`);
    }

    if (conditions.length === 0) {
      throw new ServiceError("VALIDATION_ERROR", "WHERE clause is required", 400);
    }

    const query = `UPDATE "${input.table}" SET ${setClauses.join(", ")} WHERE ${conditions.join(" AND ")} RETURNING *`;

    try {
      const result = await (ctx.db as any).execute(sql.raw(query));
      const rows = Array.isArray(result) ? result : (result.rows ?? []);

      return { rows, count: rows.length };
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
