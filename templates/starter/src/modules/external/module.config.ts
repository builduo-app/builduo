import { defineModule } from "@buildee/framework";
import type { ServiceDefinition } from "@buildee/framework";

// ── User CRUD ───────────────────────────────────────────────────────
import { createUser } from "./services/create-user.js";
import { listUsers } from "./services/list-users.js";
import { getUser } from "./services/get-user.js";
import { updateUser } from "./services/update-user.js";
import { deleteUser } from "./services/delete-user.js";

// ── Role CRUD (extends existing create/list) ────────────────────────
import { createRole } from "./services/create-role.js";
import { getRole } from "./services/get-role.js";
import { updateRole } from "./services/update-role.js";
import { deleteRole } from "./services/delete-role.js";
import { listRoles } from "./services/list-roles.js";

// ── Assignment management ───────────────────────────────────────────
import { unassignRole } from "./services/unassign-role.js";
import { unassignPermission } from "./services/unassign-permission.js";
import { listUserRoles } from "./services/list-user-roles.js";
import { listRolePermissions } from "./services/list-role-permissions.js";
import { listPermissions } from "./services/list-permissions.js";
import { assignPermission } from "./services/assign-permission.js";
import { assignRole } from "./services/assign-role.js";

// ── Generic DB row CRUD ─────────────────────────────────────────────
import { queryRows } from "./services/query-rows.js";
import { insertRow } from "./services/insert-row.js";
import { updateRow } from "./services/update-row.js";
import { deleteRow } from "./services/delete-row.js";
import { listTables } from "./services/list-tables.js";

// ── Auth Settings ───────────────────────────────────────────────────
import { getAuthSettings } from "./services/get-auth-settings.js";
import { updateAuthSettings } from "./services/update-auth-settings.js";

// ── Orchestrator Config ─────────────────────────────────────────────
import { updateOrchestratorConfig } from "./services/update-orchestrator-config.js";

// ── Storage (R2) ────────────────────────────────────────────────────
import { listStorage } from "./services/list-storage.js";
import { uploadStorage } from "./services/upload-storage.js";
import { downloadStorage } from "./services/download-storage.js";
import { deleteStorage } from "./services/delete-storage.js";

/**
 * External services that read the RBAC tables. app.config.ts appends these
 * to the external module only when RBAC is enabled; see there for why.
 */
export const externalRbacServices: ServiceDefinition[] = [
  // Roles
  createRole, getRole, updateRole, deleteRole, listRoles,
  // Assignments
  unassignRole, unassignPermission, listUserRoles, listRolePermissions,
  listPermissions, assignPermission, assignRole,
];

export default defineModule({
  name: "external",
  description: "External API for the main app — JWKS-authenticated CRUD for users and database rows",
  env: [],
  dependencies: [],
  services: [
    // Users (backed by better-auth's user table — independent of RBAC)
    createUser, listUsers, getUser, updateUser, deleteUser,
    // Generic DB
    queryRows, insertRow, updateRow, deleteRow, listTables,
    // Auth Settings
    getAuthSettings, updateAuthSettings,
    // Orchestrator Config
    updateOrchestratorConfig,
    // Storage (R2)
    listStorage, uploadStorage, downloadStorage, deleteStorage,
  ],
});
