import { describe, it, expect } from "vitest";
import { PgDialect } from "drizzle-orm/pg-core";
import type { SQL } from "drizzle-orm";
import { createServiceContext } from "./context.js";

/**
 * ctx.vectors (D35): pgvector in the app's database, through ctx.db. A fake Drizzle client
 * records the SQL it is given and answers queries.
 */
const dialect = new PgDialect();
const execCtx = { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext;

function fakeDb(rows: unknown[] = []) {
  const queries: { sql: string; params: unknown[] }[] = [];
  return {
    queries,
    db: {
      execute: async (q: SQL) => {
        const { sql, params } = dialect.sqlToQuery(q);
        queries.push({ sql: sql.replace(/\s+/g, " ").trim(), params });
        return sql.trim().startsWith("SELECT") ? rows : [];
      },
    },
  };
}

describe("ctx.vectors", () => {
  it("creates its table once, upserts and queries in the caller's tenant", async () => {
    const fake = fakeDb([{ id: "doc-1", metadata: { title: "A" }, score: "0.93" }]);
    const ctx = createServiceContext({} as CloudflareBindings, execCtx, { db: fake.db, tenant: { id: "t-1" } });

    await ctx.vectors.upsert([{ id: "doc-1", vector: [0.1, 0.2], metadata: { title: "A" } }]);
    const matches = await ctx.vectors.query([0.1, 0.2], { topK: 3, filter: { title: "A" } });
    await ctx.vectors.delete(["doc-1"]);

    expect(matches).toEqual([{ id: "doc-1", score: 0.93, metadata: { title: "A" } }]);
    const sqls = fake.queries.map((q) => q.sql);
    expect(sqls.filter((s) => s.startsWith("CREATE EXTENSION IF NOT EXISTS vector"))).toHaveLength(1);
    expect(sqls.filter((s) => s.startsWith("CREATE TABLE IF NOT EXISTS buildee_vectors"))).toHaveLength(1);

    const insert = fake.queries.find((q) => q.sql.startsWith("INSERT INTO buildee_vectors"))!;
    expect(insert.params).toEqual(["t-1", "doc-1", "[0.1,0.2]", JSON.stringify({ title: "A" })]);
    const select = fake.queries.find((q) => q.sql.startsWith("SELECT"))!;
    expect(select.sql).toContain("embedding <=> $1::vector");
    expect(select.sql).toContain("metadata @> $3::jsonb");
    expect(select.params).toEqual(["[0.1,0.2]", "t-1", JSON.stringify({ title: "A" }), "[0.1,0.2]", 3]);
    const del = fake.queries.find((q) => q.sql.startsWith("DELETE"))!;
    expect(del.params).toEqual(["t-1", "doc-1"]);
  });

  it("uses an explicit namespace and refuses malformed vectors", async () => {
    const fake = fakeDb();
    const ctx = createServiceContext({} as CloudflareBindings, execCtx, { db: fake.db, tenant: { id: "t-1" } });
    await ctx.vectors.upsert([{ id: "x", vector: [1] }], { namespace: "notes" });
    expect(fake.queries.find((q) => q.sql.startsWith("INSERT"))!.params[0]).toBe("notes");
    await expect(ctx.vectors.query([Number.NaN])).rejects.toThrow(/finite numbers/);
  });

  it("says how to get a database when the app has none", async () => {
    const ctx = createServiceContext({} as CloudflareBindings, execCtx);
    await expect(ctx.vectors.query([1, 2])).rejects.toThrow(/but the app has no database/);
  });
});
