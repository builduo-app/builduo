import { pgTable, text, timestamp } from "drizzle-orm/pg-core";

/**
 * Per-user OpenConnector runtime token, pushed from Builduo over the trusted
 * ExternalApiClient channel. Keyed by the person's id in this app (the pairwise
 * ctx.user.id the gateway vouches for). The framework reads it at request time and injects
 * a pre-scoped integrations client (`ctx.oomol`) — handler code never sees it.
 */
export const ocTokens = pgTable("oc_tokens", {
  userId: text("user_id").primaryKey(),
  token: text("token").notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});
