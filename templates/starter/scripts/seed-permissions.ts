#!/usr/bin/env npx tsx
/**
 * Seed Permissions Script
 *
 * Automatically discovers all permissions declared in service `exposure` blocks
 * across all modules, seeds them into the DB, and creates a default "admin" role
 * with every permission assigned.
 *
 * Run with: npx tsx scripts/seed-permissions.ts
 *           pnpm db:seed:permissions
 *
 * Safe to run multiple times — fully idempotent.
 */

import "dotenv/config";
import { readFileSync, existsSync, readdirSync } from "node:fs";
import { resolve, join } from "node:path";
import postgres from "postgres";
import { drizzle } from "drizzle-orm/postgres-js";
import { eq, and } from "drizzle-orm";
import { roles, permissions, rolePermissions } from "../src/modules/rbac/schemas/db.js";

const ROOT = resolve(import.meta.dirname, "..");
const MODULES_DIR = join(ROOT, "src", "modules");

const ADMIN_ROLE = {
  name: "admin",
  description: "Default administrator role with full access to all permissions",
};

// ── Permission Discovery ────────────────────────────────────────────

/**
 * Scan all module service files and extract unique permission strings
 * from their `exposure: { api: { permission: "..." } }` blocks.
 */
function discoverPermissions(): string[] {
  const found = new Set<string>();

  const moduleDirs = readdirSync(MODULES_DIR, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name);

  for (const dir of moduleDirs) {
    const servicesDir = join(MODULES_DIR, dir, "services");
    if (!existsSync(servicesDir)) continue;

    const serviceFiles = readdirSync(servicesDir)
      .filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts"));

    for (const file of serviceFiles) {
      const source = readFileSync(join(servicesDir, file), "utf-8");
      const perms = extractPermissions(source);
      for (const p of perms) found.add(p);
    }
  }

  return [...found].sort();
}

/**
 * Extract all permission strings from a service file source.
 * Matches: permission: "module:action" (handles both single and double quotes).
 */
function extractPermissions(source: string): string[] {
  const results: string[] = [];
  const pattern = /permission\s*:\s*["']([^"']+)["']/g;
  let match;
  while ((match = pattern.exec(source)) !== null) {
    results.push(match[1]);
  }
  return results;
}

// ── Seeding ─────────────────────────────────────────────────────────

async function main() {
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) {
    console.error("❌ DATABASE_URL is not set. Add it to .env or .dev.vars");
    process.exit(1);
  }

  // 1. Discover permissions from source
  const discoveredPermissions = discoverPermissions();

  if (discoveredPermissions.length === 0) {
    console.log("⚠️  No permissions found in any module service files.");
    process.exit(0);
  }

  console.log(`🔍 Discovered ${discoveredPermissions.length} permission(s) from source:\n`);
  for (const p of discoveredPermissions) {
    console.log(`   • ${p}`);
  }
  console.log("");

  // 2. Connect to DB
  const sql = postgres(databaseUrl, { max: 1 });
  const db = drizzle(sql);

  // RBAC may be disabled for this project — if the tables don't exist there's
  // nothing to seed. Skip gracefully rather than crashing.
  const [{ exists: rbacEnabled }] = await sql<{ exists: boolean }[]>`
    SELECT to_regclass('public.roles') IS NOT NULL AS exists
  `;
  if (!rbacEnabled) {
    console.log("ℹ️  RBAC tables not found — RBAC is disabled for this project. Nothing to seed.\n");
    await sql.end();
    process.exit(0);
  }

  try {
    console.log("🌱 Seeding permissions...\n");

    // 3. Upsert permissions
    const seededPermissions: { id: string; action: string }[] = [];

    for (const action of discoveredPermissions) {
      const existing = await db
        .select()
        .from(permissions)
        .where(eq(permissions.action, action));

      if (existing.length > 0) {
        console.log(`  ✓ "${action}" already exists`);
        seededPermissions.push({ id: existing[0].id, action: existing[0].action });
      } else {
        const [created] = await db
          .insert(permissions)
          .values({ action, description: null })
          .returning();
        console.log(`  + Created "${created.action}"`);
        seededPermissions.push({ id: created.id, action: created.action });
      }
    }

    // 4. Create admin role if it doesn't exist
    console.log("");
    let adminRole: { id: string; name: string };

    const existingRoles = await db
      .select()
      .from(roles)
      .where(eq(roles.name, ADMIN_ROLE.name));

    if (existingRoles.length > 0) {
      adminRole = existingRoles[0];
      console.log(`  ✓ Role "${ADMIN_ROLE.name}" already exists`);
    } else {
      const [created] = await db
        .insert(roles)
        .values({ name: ADMIN_ROLE.name, description: ADMIN_ROLE.description })
        .returning();
      adminRole = created;
      console.log(`  + Created role "${ADMIN_ROLE.name}"`);
    }

    // 5. Assign all permissions to the admin role
    console.log("");
    for (const perm of seededPermissions) {
      const existing = await db
        .select()
        .from(rolePermissions)
        .where(
          and(
            eq(rolePermissions.roleId, adminRole.id),
            eq(rolePermissions.permissionId, perm.id),
          ),
        );

      if (existing.length > 0) {
        console.log(`  ✓ "${perm.action}" already assigned to admin`);
      } else {
        await db.insert(rolePermissions).values({
          roleId: adminRole.id,
          permissionId: perm.id,
        });
        console.log(`  + Assigned "${perm.action}" to admin`);
      }
    }

    console.log("\n✅ Done! All permissions seeded and admin role configured.\n");
  } finally {
    await sql.end();
  }
}

main().catch((err) => {
  console.error("❌ Seed failed:", err);
  process.exit(1);
});
