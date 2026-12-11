/**
 * The invoice tracker's tools. Each person sees only their own invoices: every query is scoped
 * by ctx.tenant and ctx.user. Tools with a `route` are also served under /api for your own
 * frontend (documented at /openapi.json). See AGENTS.md for tool(), routes and ctx.
 */
import { z } from "zod";
import { and, asc, desc, eq, lt } from "drizzle-orm";
import { defineTools, tool, type ServiceContext } from "@builduo/framework";
import { invoices } from "./db/schema.js";

/** The caller's rows: same tenant, same person. */
function mine(ctx: ServiceContext) {
  return and(eq(invoices.tenantId, ctx.tenant!.id), eq(invoices.userId, ctx.user!.id));
}

const today = () => new Date().toISOString().slice(0, 10);

export default defineTools([
  tool({
    name: "add_invoice",
    description: "Record an invoice sent to a client. Returns the stored invoice with its id.",
    input: z.object({
      client: z.string().min(1).describe("Client name"),
      amount: z.number().positive().describe("Amount due"),
      currency: z.string().length(3).default("USD").describe("ISO currency code, e.g. USD or EUR"),
      dueDate: z.iso.date().describe("Due date, YYYY-MM-DD"),
    }),
    route: { method: "POST", path: "/invoices" },
    handler: async (input, ctx) => {
      const [invoice] = await ctx.db
        .insert(invoices)
        .values({ ...input, currency: input.currency.toUpperCase(), tenantId: ctx.tenant!.id, userId: ctx.user!.id })
        .returning();
      return { invoice };
    },
  }),

  tool({
    name: "list_invoices",
    description: "List the caller's invoices, newest first. Set unpaidOnly to hide paid ones.",
    input: z.object({
      unpaidOnly: z.boolean().default(false).describe("Only invoices not yet paid"),
      limit: z.number().int().min(1).max(100).default(50),
    }),
    route: { method: "GET", path: "/invoices" },
    handler: async (input, ctx) => {
      const where = input.unpaidOnly ? and(mine(ctx), eq(invoices.paid, false)) : mine(ctx);
      const rows = await ctx.db.select().from(invoices).where(where).orderBy(desc(invoices.createdAt)).limit(input.limit);
      return { invoices: rows };
    },
  }),

  tool({
    name: "list_overdue",
    description:
      "List the caller's unpaid invoices past their due date. With notify=true, also emails the caller the list (used by daily reminders).",
    input: z.object({
      notify: z.boolean().default(false).describe("Email the caller the overdue list"),
    }),
    handler: async (input, ctx) => {
      const overdue = await ctx.db
        .select()
        .from(invoices)
        .where(and(mine(ctx), eq(invoices.paid, false), lt(invoices.dueDate, today())))
        .orderBy(asc(invoices.dueDate));

      if (!input.notify || overdue.length === 0) return { overdue, emailed: false };

      const text = overdue.map((i) => `- ${i.client}: ${i.amount} ${i.currency}, due ${i.dueDate}`).join("\n");
      try {
        await ctx.notify(ctx.user!, { subject: `${overdue.length} overdue invoice(s)`, text });
        return { overdue, emailed: true };
      } catch (err) {
        // Don't fail the whole call over the email, but never hide why it wasn't sent
        console.error("[list_overdue] email not sent:", err);
        return { overdue, emailed: false, emailError: err instanceof Error ? err.message : String(err) };
      }
    },
  }),

  tool({
    name: "mark_paid",
    description: "Mark one of the caller's invoices as paid.",
    input: z.object({ id: z.uuid().describe("Invoice id from add_invoice or list_invoices") }),
    route: { method: "POST", path: "/invoices/{id}/paid" },
    handler: async (input, ctx) => {
      const [invoice] = await ctx.db
        .update(invoices)
        .set({ paid: true, paidAt: new Date() })
        .where(and(mine(ctx), eq(invoices.id, input.id)))
        .returning();
      if (!invoice) throw new Error(`No invoice ${input.id} found among your invoices`);
      return { invoice };
    },
  }),
]);
