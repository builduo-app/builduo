import { defineModule } from "@buildee/framework";
import { createRole } from "./services/create-role.js";
import { listRoles } from "./services/list-roles.js";
import { createPermission } from "./services/create-permission.js";
import { listPermissions } from "./services/list-permissions.js";
import { assignPermission } from "./services/assign-permission.js";
import { assignRole } from "./services/assign-role.js";
import { getProfile } from "./services/get-profile.js";

export default defineModule({
  name: "rbac",
  description: "RBAC persistence — users, roles, permissions, and management API",
  env: [],
  dependencies: [],
  services: [createRole, listRoles, createPermission, listPermissions, assignPermission, assignRole, getProfile],
});
