import { pgTable, uuid, text, timestamp } from "drizzle-orm/pg-core";
import { user } from "./auth-schema.js";

/**
 * Per-user OpenConnector runtime token, pushed from Builduo over the trusted
 * ExternalApiClient channel. Keyed by the Builduo user UUID (== users.id ==
 * JWKS/session claims.sub). The framework reads it at request time and injects
 * a pre-scoped integrations client (`ctx.oomol`) — handler code never sees it.
 */
export const ocTokens = pgTable("oc_tokens", {
  userId: uuid("user_id").primaryKey().references(() => user.id, { onDelete: "cascade" }),
  token: text("token").notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});
