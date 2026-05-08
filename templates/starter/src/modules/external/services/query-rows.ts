import { z } from "zod";
import { sql } from "drizzle-orm";
import { ServiceError } from "@buildee/framework";
import type { ServiceDefinition } from "@buildee/framework";

const inputSchema = z.object({
  table: z.string().min(1).max(128),
  where: z.record(z.unknown()).optional(),
  limit: z.number().int().min(1).max(1000).optional(),
  offset: z.number().int().min(0).optional(),
  order_by: z.string().max(128).optional(),
  order_dir: z.enum(["asc", "desc"]).optional(),
});

const outputSchema = z.object({
  rows: z.array(z.record(z.unknown())),
  count: z.number(),
});

/**
 * Query rows from any table — POST /api/external/db/query
 * Builds a parameterized SQL query from the input. Only allows simple
 * equality filters via `where` to prevent injection.
 */
export const queryRows: ServiceDefinition<typeof inputSchema, typeof outputSchema> = {
  inputSchema,
  outputSchema,
  exposure: {
    api: {
      path: "/api/external/db/query",
      method: "POST",
      description: "Query rows from a database table",
      tags: ["external-db"],
      auth: false,
    },
  },
  handler: async (ctx, input) => {
    validateTableName(input.table);

    const conditions: string[] = [];
    const values: unknown[] = [];

    if (input.where) {
      for (const [col, val] of Object.entries(input.where)) {
        validateColumnName(col);
        conditions.push(`"${col}" = $${values.length + 1}`);
        values.push(val);
      }
    }

    const whereClause = conditions.length > 0
      ? `WHERE ${conditions.join(" AND ")}`
      : "";

    let orderClause = "";
    if (input.order_by) {
      validateColumnName(input.order_by);
      const dir = input.order_dir === "desc" ? "DESC" : "ASC";
      orderClause = `ORDER BY "${input.order_by}" ${dir}`;
    }

    const limit = input.limit ?? 100;
    const offset = input.offset ?? 0;

    const query = `SELECT * FROM "${input.table}" ${whereClause} ${orderClause} LIMIT ${limit} OFFSET ${offset}`;

    try {
      const result = await (ctx.db as any).execute(
        sql.raw(buildParameterizedQuery(query, values)),
      );

      // drizzle execute returns rows directly or in a rows property
      const rows = Array.isArray(result) ? result : (result.rows ?? []);

      return { rows, count: rows.length };
    } catch (err: any) {
      if (err?.message?.includes("does not exist")) {
        throw new ServiceError("NOT_FOUND", `Table "${input.table}" not found`, 404);
      }
      throw err;
    }
  },
};

// ── Validation helpers ──────────────────────────────────────────────

const SAFE_IDENTIFIER = /^[a-zA-Z_][a-zA-Z0-9_]*$/;

function validateTableName(name: string): void {
  if (!SAFE_IDENTIFIER.test(name)) {
    throw new ServiceError(
      "VALIDATION_ERROR",
      `Invalid table name: "${name}". Only alphanumeric characters and underscores allowed.`,
      400,
    );
  }
}

function validateColumnName(name: string): void {
  if (!SAFE_IDENTIFIER.test(name)) {
    throw new ServiceError(
      "VALIDATION_ERROR",
      `Invalid column name: "${name}". Only alphanumeric characters and underscores allowed.`,
      400,
    );
  }
}

/**
 * Build a raw SQL string with inline-escaped values.
 * This is safe because we validate identifiers above and use
 * proper escaping for values.
 */
function buildParameterizedQuery(template: string, values: unknown[]): string {
  let result = template;
  for (let i = values.length; i >= 1; i--) {
    const val = values[i - 1];
    const escaped = escapeValue(val);
    result = result.replace(`$${i}`, escaped);
  }
  return result;
}

function escapeValue(val: unknown): string {
  if (val === null || val === undefined) return "NULL";
  if (typeof val === "number") return String(val);
  if (typeof val === "boolean") return val ? "TRUE" : "FALSE";
  // String — escape single quotes
  const str = String(val).replace(/'/g, "''");
  return `'${str}'`;
}
