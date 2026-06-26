import { z } from "zod";
import { sql } from "drizzle-orm";
import { defineService } from "@buildee/framework";

/**
 * List all tables with columns — GET /api/external/db/tables
 * Returns every table in the public schema along with its column metadata.
 */
export const listTables = defineService({
  inputSchema: z.object({}),
  outputSchema: z.object({
    tables: z.array(
      z.object({
        name: z.string(),
        columns: z.array(
          z.object({
            name: z.string(),
            type: z.string(),
            nullable: z.boolean(),
            isPrimaryKey: z.boolean(),
            defaultValue: z.unknown(),
          }),
        ),
      }),
    ),
  }),
  exposure: {
    api: {
      path: "/api/external/db/tables",
      method: "GET",
      description: "List all database tables with column metadata",
      tags: ["external-db"],
      auth: false,
    },
  },
  handler: async (ctx) => {
    const result = await (ctx.db as any).execute(sql`
      SELECT 
        t.table_name as name,
        json_agg(
          json_build_object(
            'name', c.column_name,
            'type', c.data_type,
            'nullable', c.is_nullable = 'YES',
            'isPrimaryKey', EXISTS (
              SELECT 1 FROM information_schema.key_column_usage k
              WHERE k.table_name = t.table_name 
              AND k.column_name = c.column_name
              AND k.constraint_name LIKE '%pkey'
            ),
            'defaultValue', c.column_default
          )
          ORDER BY c.ordinal_position
        ) as columns
      FROM information_schema.tables t
      JOIN information_schema.columns c ON c.table_name = t.table_name
      WHERE t.table_schema = 'public'
      GROUP BY t.table_name
    `);

    const rows = Array.isArray(result) ? result : (result.rows ?? []);

    const tables = rows.map((row: any) => ({
      name: row.name,
      columns: row.columns,
    }));

    return { tables };
  },
});
