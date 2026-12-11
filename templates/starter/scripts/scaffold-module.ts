#!/usr/bin/env npx tsx
/**
 * Module Scaffolder CLI
 *
 * Creates a new module directory with module.config.ts, schemas/db.ts,
 * and an empty services/ folder — wired into src/app.config.ts automatically.
 *
 * Usage:
 *   npx tsx scripts/scaffold-module.ts <module-name>
 *   npx tsx scripts/scaffold-module.ts <module-name> --description "My module"
 *
 * Examples:
 *   npx tsx scripts/scaffold-module.ts billing
 *   npx tsx scripts/scaffold-module.ts notifications --description "Push & email notifications"
 */

import { existsSync, mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { resolve, join } from "node:path";

const ROOT = resolve(import.meta.dirname, "..");
const MODULES_DIR = join(ROOT, "src", "modules");
const CONFIG_FILE = join(ROOT, "src", "app.config.ts");

function log(msg: string) {
  console.log(`\x1b[36m[scaffold-module]\x1b[0m ${msg}`);
}
function success(msg: string) {
  console.log(`\x1b[32m✔\x1b[0m ${msg}`);
}
function error(msg: string) {
  console.error(`\x1b[31m✖\x1b[0m ${msg}`);
}

// ── Validation ──────────────────────────────────────────────────────

const MODULE_NAME_RE = /^[a-z][a-z0-9-]*$/;

function validateName(name: string): boolean {
  if (!MODULE_NAME_RE.test(name)) {
    error(
      `Invalid module name "${name}". Use lowercase letters, numbers, and hyphens (e.g. "billing", "user-profiles").`,
    );
    return false;
  }
  return true;
}

// ── File Templates ──────────────────────────────────────────────────

function moduleConfigTemplate(name: string, description: string): string {
  return `import { defineModule } from "@builduo/framework";

export default defineModule({
  name: "${name}",
  description: "${description}",
  env: [],
  dependencies: [],
  services: [],
});
`;
}

function dbSchemaTemplate(name: string): string {
  const tableName = name.replace(/-/g, "_");
  return `import { pgTable, uuid, varchar, text, timestamp } from "drizzle-orm/pg-core";

/** ${name} table */
export const ${toCamelCase(tableName)} = pgTable("${tableName}", {
  id: uuid("id").defaultRandom().primaryKey(),
  name: varchar("name", { length: 255 }).notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
});
`;
}

// ── Register in app.config.ts ───────────────────────────────────────

function registerModuleInConfig(name: string) {
  let content = readFileSync(CONFIG_FILE, "utf-8");

  const varName = toCamelCase(name) + "Module";
  const importLine = `import ${varName} from "./modules/${name}/module.config.js";`;

  if (content.includes(importLine)) {
    log("Module already imported in app.config.ts — skipping");
    return;
  }

  // 1. Add the import after the last module import
  const importPattern = /import \w+Module from "\.\/modules\/[^"]+";/g;
  let lastImportMatch: RegExpExecArray | null = null;
  let match: RegExpExecArray | null;
  while ((match = importPattern.exec(content)) !== null) {
    lastImportMatch = match;
  }

  if (lastImportMatch) {
    const insertPos = lastImportMatch.index + lastImportMatch[0].length;
    content =
      content.slice(0, insertPos) +
      `\n${importLine}` +
      content.slice(insertPos);
  } else {
    // No existing module imports — add before the config object
    const configLine = "const config: AppConfig";
    const idx = content.indexOf(configLine);
    if (idx === -1) {
      log("Could not find config in app.config.ts — register manually:");
      log(`  ${importLine}`);
      return;
    }
    content =
      content.slice(0, idx) +
      `${importLine}\n\n` +
      content.slice(idx);
  }

  // 2. Add the module to the modules array
  //    Find the last entry in the modules array and append after it
  // `const modules: ModuleConfig[] = [...]` (the template), or an inline `modules: [...]`
  const modulesArrayPattern = /(?:const modules: ModuleConfig\[\] = |modules:\s*)\[([^\]]*)\]/s;
  const modulesMatch = modulesArrayPattern.exec(content);
  if (modulesMatch) {
    const arrayContent = modulesMatch[1];
    const lastCommaOrEntry = arrayContent.lastIndexOf(",");
    const lastEntry = lastCommaOrEntry !== -1
      ? arrayContent.slice(0, lastCommaOrEntry + 1)
      : arrayContent;

    // Find the position of the closing bracket
    const closingBracketPos = modulesMatch.index + modulesMatch[0].lastIndexOf("]");
    // Insert before the closing bracket, after the last entry
    const beforeBracket = content.slice(0, closingBracketPos).trimEnd();
    const needsComma = beforeBracket.endsWith(",") ? "" : ",";
    content =
      beforeBracket +
      needsComma +
      `\n    ${varName},` +
      "\n  " +
      content.slice(closingBracketPos);
  } else {
    log("Could not find modules array in app.config.ts — add manually:");
    log(`  ${varName}`);
  }

  writeFileSync(CONFIG_FILE, content, "utf-8");
}

// ── Utilities ───────────────────────────────────────────────────────

function toCamelCase(str: string): string {
  return str.replace(/-([a-z])/g, (_, c) => c.toUpperCase());
}

// ── Scaffold ────────────────────────────────────────────────────────

function scaffold(name: string, description: string) {
  const moduleDir = join(MODULES_DIR, name);

  if (existsSync(moduleDir)) {
    error(`Module "${name}" already exists at src/modules/${name}`);
    process.exit(1);
  }

  // Create directories
  log(`Creating src/modules/${name}/`);
  mkdirSync(join(moduleDir, "services"), { recursive: true });
  mkdirSync(join(moduleDir, "schemas"), { recursive: true });

  // Write module.config.ts
  writeFileSync(
    join(moduleDir, "module.config.ts"),
    moduleConfigTemplate(name, description),
  );
  success("Created module.config.ts");

  // Write schemas/db.ts
  writeFileSync(
    join(moduleDir, "schemas", "db.ts"),
    dbSchemaTemplate(name),
  );
  success("Created schemas/db.ts");

  // Register in app.config.ts
  log("Registering module in src/app.config.ts");
  registerModuleInConfig(name);
  success("Module registered in app.config.ts");

  console.log(`
\x1b[32m✔ Module "${name}" scaffolded!\x1b[0m

  src/modules/${name}/
  ├── module.config.ts
  ├── schemas/
  │   └── db.ts
  └── services/

Next steps:
  1. Edit schemas/db.ts to define your tables
  2. Add services:  pnpm scaffold:service ${name} <service-name>
  3. Wire services into module.config.ts
`);
}

// ── CLI Entry Point ─────────────────────────────────────────────────

const args = process.argv.slice(2);
const name = args.find((a) => !a.startsWith("-"));
const descIdx = args.indexOf("--description");
const description =
  descIdx !== -1 && args[descIdx + 1]
    ? args[descIdx + 1]
    : name
      ? `${name.charAt(0).toUpperCase() + name.slice(1).replace(/-/g, " ")} module`
      : "";

if (!name || name.startsWith("-")) {
  console.log(`
Usage:
  npx tsx scripts/scaffold-module.ts <module-name>
  npx tsx scripts/scaffold-module.ts <module-name> --description "My module"

Examples:
  npx tsx scripts/scaffold-module.ts billing
  npx tsx scripts/scaffold-module.ts notifications --description "Push & email notifications"
`);
  process.exit(0);
}

if (!validateName(name)) process.exit(1);
scaffold(name, description);
