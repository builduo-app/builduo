import { integer, real, sqliteTable, text } from "drizzle-orm/sqlite-core";

// This app's database is Cloudflare D1 (SQLite): ctx.db is typed for D1, and ctx.vectors (which
// needs Postgres) is unavailable. It can be self-hosted (`builduo self-host`), not hosted on Builduo.
declare module "@builduo/framework" {
  interface Register {
    database: "d1";
  }
}

/** One row per invoice, owned by the person who added it (tenantId + userId). */
export const invoices = sqliteTable("invoices", {
  id: text("id")
    .primaryKey()
    .$defaultFn(() => crypto.randomUUID()),
  tenantId: text("tenant_id").notNull(),
  userId: text("user_id").notNull(),
  client: text("client").notNull(),
  amount: real("amount").notNull(),
  currency: text("currency").notNull().default("USD"),
  /** YYYY-MM-DD */
  dueDate: text("due_date").notNull(),
  paid: integer("paid", { mode: "boolean" }).notNull().default(false),
  paidAt: integer("paid_at", { mode: "timestamp" }),
  createdAt: integer("created_at", { mode: "timestamp" })
    .notNull()
    .$defaultFn(() => new Date()),
});
