#!/usr/bin/env npx tsx
/**
 * Module Installer CLI
 *
 * Installs a pre-built module from the module repository into the project.
 * Copies all files, registers the module in src/app.config.ts, and merges
 * npm dependencies into package.json.
 *
 * Usage:
 *   npx tsx scripts/install-module.ts <module-name> [custom-name]
 *   npx tsx scripts/install-module.ts <module-name> --repo /custom/path
 *   npx tsx scripts/install-module.ts --list
 *
 * Examples:
 *   npx tsx scripts/install-module.ts google-sheets
 *   npx tsx scripts/install-module.ts google-sheets my-sheets
 *   npx tsx scripts/install-module.ts --list
 */

import {
  existsSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  readdirSync,
  cpSync,
  statSync,
} from "node:fs";
import { resolve, join, relative } from "node:path";

const ROOT = resolve(import.meta.dirname, "..");
const MODULES_DIR = join(ROOT, "src", "modules");
const CONFIG_FILE = join(ROOT, "src", "app.config.ts");
const SCHEMA_BARREL = join(ROOT, "src", "db", "schema.ts");
const PACKAGE_JSON = join(ROOT, "package.json");
const DEFAULT_REPO = join(ROOT, '..', "module-repo");

// ── Logging ─────────────────────────────────────────────────────────

function log(msg: string) {
  console.log(`\x1b[36m[install-module]\x1b[0m ${msg}`);
}
function success(msg: string) {
  console.log(`\x1b[32m✔\x1b[0m ${msg}`);
}
function error(msg: string) {
  console.error(`\x1b[31m✖\x1b[0m ${msg}`);
}

// ── Utilities ───────────────────────────────────────────────────────

function toCamelCase(str: string): string {
  return str.replace(/-([a-z])/g, (_, c) => c.toUpperCase());
}

interface Manifest {
  name: string;
  description: string;
  version: string;
  author?: string;
  dependencies?: Record<string, string>;
  env?: { name: string; type: string; description: string; required: boolean }[];
  wrangler?: Record<string, unknown>;
}

function readManifest(repoModuleDir: string): Manifest {
  const manifestPath = join(repoModuleDir, "manifest.json");
  if (!existsSync(manifestPath)) {
    error(`No manifest.json found in ${repoModuleDir}`);
    process.exit(1);
  }
  return JSON.parse(readFileSync(manifestPath, "utf-8"));
}

// ── List Available Modules ──────────────────────────────────────────

function listModules(repoDir: string) {
  if (!existsSync(repoDir)) {
    error(`Module repository not found at ${repoDir}`);
    process.exit(1);
  }

  const entries = readdirSync(repoDir).filter((e) =>
    statSync(join(repoDir, e)).isDirectory(),
  );

  if (entries.length === 0) {
    log("No modules found in the repository.");
    return;
  }

  console.log("\n\x1b[1mAvailable modules:\x1b[0m\n");

  for (const name of entries) {
    const manifest = readManifest(join(repoDir, name));
    const installed = existsSync(join(MODULES_DIR, name));
    const status = installed ? " \x1b[33m(installed)\x1b[0m" : "";
    console.log(`  \x1b[36m${manifest.name}\x1b[0m v${manifest.version}${status}`);
    console.log(`    ${manifest.description}`);
    if (manifest.dependencies && Object.keys(manifest.dependencies).length > 0) {
      console.log(`    deps: ${Object.keys(manifest.dependencies).join(", ")}`);
    }
    if (manifest.env && manifest.env.length > 0) {
      console.log(`    env:  ${manifest.env.map((e) => e.name).join(", ")}`);
    }
    console.log();
  }
}

// ── Copy Module Files ───────────────────────────────────────────────

function copyModule(repoModuleDir: string, targetDir: string) {
  // Copy everything except manifest.json
  cpSync(repoModuleDir, targetDir, {
    recursive: true,
    filter: (src) => {
      const rel = relative(repoModuleDir, src);
      return rel !== "manifest.json";
    },
  });
}

// ── Fix Import Paths ────────────────────────────────────────────────
// Repo modules import from "@buildee/framework" — no path rewriting needed.

// ── Merge Dependencies into package.json ────────────────────────────

function mergeDependencies(deps: Record<string, string>): string[] {
  const pkg = JSON.parse(readFileSync(PACKAGE_JSON, "utf-8"));
  const added: string[] = [];

  for (const [name, version] of Object.entries(deps)) {
    if (!pkg.dependencies?.[name]) {
      pkg.dependencies = pkg.dependencies ?? {};
      pkg.dependencies[name] = version;
      added.push(`${name}@${version}`);
    }
  }

  if (added.length > 0) {
    // Sort dependencies alphabetically
    const sorted: Record<string, string> = {};
    for (const key of Object.keys(pkg.dependencies).sort()) {
      sorted[key] = pkg.dependencies[key];
    }
    pkg.dependencies = sorted;
    writeFileSync(PACKAGE_JSON, JSON.stringify(pkg, null, 2) + "\n", "utf-8");
  }

  return added;
}

// ── Register in app.config.ts ────────────────────────────────────────

function registerModuleInConfig(targetName: string) {
  let content = readFileSync(CONFIG_FILE, "utf-8");

  const varName = toCamelCase(targetName) + "Module";
  const importLine = `import ${varName} from "./modules/${targetName}/module.config.js";`;

  if (content.includes(importLine)) {
    log("Module already imported in app.config.ts — skipping registration");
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
  // `const modules: ModuleConfig[] = [...]` (the template), or an inline `modules: [...]`
  const modulesArrayPattern = /(?:const modules: ModuleConfig\[\] = |modules:\s*)\[([^\]]*)\]/s;
  const modulesMatch = modulesArrayPattern.exec(content);
  if (modulesMatch) {
    const closingBracketPos = modulesMatch.index + modulesMatch[0].lastIndexOf("]");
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

// ── Register in src/db/schema.ts (Drizzle barrel) ────────────────────

function registerSchemaInBarrel(targetName: string, targetDir: string) {
  const schemaFile = join(targetDir, "schemas", "db.ts");
  if (!existsSync(schemaFile)) {
    log("No schemas/db.ts in module — skipping schema barrel registration");
    return;
  }

  if (!existsSync(SCHEMA_BARREL)) {
    log("No src/db/schema.ts barrel found — skipping schema registration");
    return;
  }

  let content = readFileSync(SCHEMA_BARREL, "utf-8");
  const exportLine = `export * from "../modules/${targetName}/schemas/db.js";`;

  if (content.includes(exportLine)) {
    log("Schema already exported in src/db/schema.ts — skipping");
    return;
  }

  // Append the re-export at the end of the file
  const trimmed = content.trimEnd();
  content = trimmed + "\n" + exportLine + "\n";
  writeFileSync(SCHEMA_BARREL, content, "utf-8");
}

// ── Install ─────────────────────────────────────────────────────────

function install(moduleName: string, targetName: string, repoDir: string) {
  const repoModuleDir = join(repoDir, moduleName);
  const targetDir = join(MODULES_DIR, targetName);

  // Validate source exists
  if (!existsSync(repoModuleDir)) {
    error(`Module "${moduleName}" not found in repository at ${repoDir}`);
    log("Run with --list to see available modules.");
    process.exit(1);
  }

  // Check if already installed
  if (existsSync(targetDir)) {
    error(`Module "${targetName}" is already installed at src/modules/${targetName}`);
    log("Remove the existing module first if you want to reinstall.");
    process.exit(1);
  }

  const manifest = readManifest(repoModuleDir);
  const displayName = targetName !== moduleName ? `${manifest.name} → ${targetName}` : manifest.name;

  console.log(`\n\x1b[1mInstalling ${displayName} v${manifest.version}\x1b[0m`);
  console.log(`  ${manifest.description}\n`);

  // 1. Copy module files
  log(`Copying module to src/modules/${targetName}/`);
  mkdirSync(targetDir, { recursive: true });
  copyModule(repoModuleDir, targetDir);
  success("Module files copied");

  // 2. Merge npm dependencies
  if (manifest.dependencies && Object.keys(manifest.dependencies).length > 0) {
    log("Merging dependencies into package.json");
    const added = mergeDependencies(manifest.dependencies);
    if (added.length > 0) {
      success(`Added dependencies: ${added.join(", ")}`);
    } else {
      log("All dependencies already present");
    }
  }

  // 3. Register in app.config.ts
  log("Registering module in src/app.config.ts");
  registerModuleInConfig(targetName);
  success("Module registered in app.config.ts");

  // 4. Register schema in Drizzle barrel (src/db/schema.ts)
  log("Checking for schema to register in src/db/schema.ts");
  registerSchemaInBarrel(targetName, targetDir);
  success("Schema barrel updated");

  // 5. Summary
  console.log(`
\x1b[32m✔ Module "${targetName}" installed!\x1b[0m

  src/modules/${targetName}/
  ├── module.config.ts
  ├── manifest.json
  ├── schemas/
  │   └── db.ts
  └── services/
      └── ...`);

  // Environment variables reminder
  if (manifest.env && manifest.env.length > 0) {
    console.log(`
\x1b[33mRequired environment variables:\x1b[0m`);
    for (const env of manifest.env) {
      const req = env.required ? "(required)" : "(optional)";
      console.log(`  ${env.name} — ${env.description} ${req}`);
    }
    console.log(`\n  Add these to your .dev.vars file for local development.`);
  }

  // Wrangler bindings reminder
  if (manifest.wrangler && Object.keys(manifest.wrangler).length > 0) {
    console.log(`
\x1b[33mWrangler bindings needed:\x1b[0m
  Check the module's manifest.json for required wrangler.jsonc additions.`);
  }

  console.log(`
\x1b[36mNext steps:\x1b[0m
  1. pnpm install          (if new dependencies were added)
  2. Add env vars to .dev.vars
  3. pnpm dev
`);
}

// ── CLI Entry Point ─────────────────────────────────────────────────

const args = process.argv.slice(2);

// Parse --repo flag
const repoIdx = args.indexOf("--repo");
const repoDir =
  repoIdx !== -1 && args[repoIdx + 1]
    ? resolve(args[repoIdx + 1])
    : DEFAULT_REPO;

if (args.includes("--list") || args.includes("-l")) {
  listModules(repoDir);
  process.exit(0);
}

if (args.includes("--help") || args.includes("-h") || args.length === 0) {
  console.log(`
Usage:
  npx tsx scripts/install-module.ts <module-name> [custom-name]
  npx tsx scripts/install-module.ts --list
  npx tsx scripts/install-module.ts <module-name> --repo /path/to/repo

Options:
  --list, -l    List available modules in the repository
  --repo        Path to module repository (default: ./module-repo/modules)
  --help, -h    Show this help message

Examples:
  npx tsx scripts/install-module.ts google-sheets
  npx tsx scripts/install-module.ts google-sheets my-sheets
  npx tsx scripts/install-module.ts --list
`);
  process.exit(0);
}

// Collect positional args (not flags, not --repo values)
const positional = args.filter(
  (a, i) => !a.startsWith("-") && args[i - 1] !== "--repo",
);

const moduleName = positional[0];
const targetName = positional[1] ?? moduleName;

if (!moduleName) {
  error("No module name provided. Run with --list to see available modules.");
  process.exit(1);
}

install(moduleName, targetName, repoDir);
