import { boolean, date, numeric, pgTable, text, timestamp, uuid } from "drizzle-orm/pg-core";

/** One row per invoice, owned by the person who added it (tenantId + userId). */
export const invoices = pgTable("invoices", {
  id: uuid("id").defaultRandom().primaryKey(),
  tenantId: text("tenant_id").notNull(),
  userId: text("user_id").notNull(),
  client: text("client").notNull(),
  amount: numeric("amount", { mode: "number" }).notNull(),
  currency: text("currency").notNull().default("USD"),
  dueDate: date("due_date").notNull(),
  paid: boolean("paid").notNull().default(false),
  paidAt: timestamp("paid_at"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
});
