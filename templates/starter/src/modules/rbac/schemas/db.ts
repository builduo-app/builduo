import { pgTable, uuid, varchar, text, timestamp, primaryKey } from "drizzle-orm/pg-core";
import { user } from "../../../db/auth-schema.js";

/**
 * Re-export the better-auth user table so RBAC references the same table.
 * No separate "users" definition needed — better-auth owns the schema.
 */
export { user as users } from "../../../db/auth-schema.js";

/** Roles table — stores role definitions */
export const roles = pgTable("roles", {
  id: uuid("id").defaultRandom().primaryKey(),
  name: varchar("name", { length: 100 }).unique().notNull(),
  description: text("description"),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
});

/** Permissions table — stores permission definitions */
export const permissions = pgTable("permissions", {
  id: uuid("id").defaultRandom().primaryKey(),
  action: varchar("action", { length: 100 }).unique().notNull(),
  description: text("description"),
});

/** User-Roles join table — many-to-many between users and roles */
export const userRoles = pgTable("user_roles", {
  userId: uuid("user_id").notNull().references(() => user.id, { onDelete: "cascade" }),
  roleId: uuid("role_id").notNull().references(() => roles.id, { onDelete: "cascade" }),
  assignedAt: timestamp("assigned_at", { withTimezone: true }).defaultNow().notNull(),
}, (table) => [
  primaryKey({ columns: [table.userId, table.roleId] }),
]);

/** Role-Permissions join table — many-to-many between roles and permissions */
export const rolePermissions = pgTable("role_permissions", {
  roleId: uuid("role_id").notNull().references(() => roles.id, { onDelete: "cascade" }),
  permissionId: uuid("permission_id").notNull().references(() => permissions.id, { onDelete: "cascade" }),
  /** Data scope: 'all' = access all records, 'own' = only records owned by the user */
  dataScope: varchar("data_scope", { length: 20 }).notNull().default("all"),
  assignedAt: timestamp("assigned_at", { withTimezone: true }).defaultNow().notNull(),
}, (table) => [
  primaryKey({ columns: [table.roleId, table.permissionId] }),
]);
