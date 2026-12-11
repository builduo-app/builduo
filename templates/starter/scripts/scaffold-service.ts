#!/usr/bin/env npx tsx
/**
 * Service Scaffolder CLI
 *
 * Creates a new service file inside an existing module's services/ directory
 * and wires it into the module's module.config.ts.
 *
 * Usage:
 *   npx tsx scripts/scaffold-service.ts <module-name> <service-name> [options]
 *
 * Options:
 *   --route    Also serve it under /api for your own frontend, e.g. --route "GET /tasks/{id}"
 *   --cron     Run it on a schedule instead (e.g. --cron "0 * * * *")
 *   --queue    Run it as a queue worker instead (e.g. --queue my-queue)
 *
 * Without --cron or --queue the service is an MCP tool (tool()); --route gives it an HTTP route
 * too, written without /api (the framework adds it). Routes are opt-in: only add one when a
 * frontend calls it.
 *
 * Examples:
 *   npx tsx scripts/scaffold-service.ts tasks update-task
 *   npx tsx scripts/scaffold-service.ts tasks get-task --route "GET /tasks/{id}"
 *   npx tsx scripts/scaffold-service.ts billing charge --queue billing-jobs
 *   npx tsx scripts/scaffold-service.ts analytics daily-report --cron "0 0 * * *"
 */

import { existsSync, writeFileSync, readFileSync } from "node:fs";
import { resolve, join } from "node:path";

const ROOT = resolve(import.meta.dirname, "..");
const MODULES_DIR = join(ROOT, "src", "modules");

function log(msg: string) {
  console.log(`\x1b[36m[scaffold-service]\x1b[0m ${msg}`);
}
function success(msg: string) {
  console.log(`\x1b[32m✔\x1b[0m ${msg}`);
}
function error(msg: string) {
  console.error(`\x1b[31m✖\x1b[0m ${msg}`);
}

// ── Validation ──────────────────────────────────────────────────────

const NAME_RE = /^[a-z][a-z0-9-]*$/;
const VALID_METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE"] as const;

// ── Utilities ───────────────────────────────────────────────────────

function toCamelCase(str: string): string {
  return str.replace(/-([a-z])/g, (_, c) => c.toUpperCase());
}

function toSnakeCase(str: string): string {
  return str.replace(/-/g, "_");
}

// ── Service File Template ───────────────────────────────────────────

interface ServiceOptions {
  moduleName: string;
  serviceName: string;
  route?: { method: string; path: string };
  cron?: string;
  queue?: string;
}

function serviceTemplate(opts: ServiceOptions): string {
  const camel = toCamelCase(opts.serviceName);
  const snake = toSnakeCase(opts.serviceName);

  if (opts.cron || opts.queue) {
    const exposure = opts.cron
      ? `schedule: { cron: "${opts.cron}" }`
      : `queue: { name: "${opts.queue}", batchSize: 10, retries: 3 }`;
    return `import { defineService } from "@builduo/framework";
import { z } from "zod";

/**
 * ${camel} — TODO: add description
 */
export const ${camel} = defineService({
  inputSchema: z.object({
    // TODO: define input schema
  }),
  outputSchema: z.object({
    success: z.boolean(),
  }),
  exposure: {
    ${exposure},
  },
  handler: async (_ctx, _input) => {
    // TODO: implement ${opts.serviceName}
    return { success: true };
  },
});
`;
  }

  const route = opts.route ? `\n  route: { method: "${opts.route.method}", path: "${opts.route.path}" },` : "";
  // Path parameters must be input fields
  const params = (opts.route?.path.match(/\{(\w+)\}/g) ?? []).map((p) => `\n    ${p.slice(1, -1)}: z.string(),`).join("");
  return `import { tool } from "@builduo/framework";
import { z } from "zod";

/**
 * ${camel} — TODO: add description
 */
export const ${camel} = tool({
  name: "${snake}",
  description: "TODO: describe ${opts.serviceName} (the model reads this to decide when to call it)",
  input: z.object({${params}
    // TODO: define input schema
  }),${route}
  handler: async (_input, _ctx) => {
    // TODO: implement ${opts.serviceName}
    return { success: true };
  },
});
`;
}

// ── Wire into module.config.ts ──────────────────────────────────────

function wireIntoModuleConfig(moduleName: string, serviceName: string) {
  const configPath = join(MODULES_DIR, moduleName, "module.config.ts");
  let content = readFileSync(configPath, "utf-8");

  const camel = toCamelCase(serviceName);
  const importLine = `import { ${camel} } from "./services/${serviceName}.js";`;

  if (content.includes(importLine)) {
    log("Service already imported in module.config.ts — skipping");
    return;
  }

  // Insert import after the last existing import statement
  const importPattern = /^import .+$/gm;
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
    content = `${importLine}\n${content}`;
  }

  // Add to services array
  const servicesArrayPattern = /services:\s*\[([^\]]*)\]/s;
  const servicesMatch = servicesArrayPattern.exec(content);
  if (servicesMatch) {
    const existing = servicesMatch[1].trim();
    const newServices = existing
      ? `${existing}, ${camel}`
      : camel;
    content = content.replace(
      servicesArrayPattern,
      `services: [${newServices}]`,
    );
  }

  writeFileSync(configPath, content, "utf-8");
}

// ── Scaffold ────────────────────────────────────────────────────────

function scaffold(opts: ServiceOptions) {
  const moduleDir = join(MODULES_DIR, opts.moduleName);
  const servicesDir = join(moduleDir, "services");
  const serviceFile = join(servicesDir, `${opts.serviceName}.ts`);

  if (!existsSync(moduleDir)) {
    error(
      `Module "${opts.moduleName}" not found at src/modules/${opts.moduleName}. Scaffold it first:\n  pnpm scaffold:module ${opts.moduleName}`,
    );
    process.exit(1);
  }

  if (existsSync(serviceFile)) {
    error(`Service file already exists: src/modules/${opts.moduleName}/services/${opts.serviceName}.ts`);
    process.exit(1);
  }

  // Write service file
  log(`Creating services/${opts.serviceName}.ts`);
  writeFileSync(serviceFile, serviceTemplate(opts));
  success("Service file created");

  // Wire into module.config.ts
  log("Wiring into module.config.ts");
  wireIntoModuleConfig(opts.moduleName, opts.serviceName);
  success("Service registered in module.config.ts");

  console.log(`
\x1b[32m✔ Service "${opts.serviceName}" scaffolded in module "${opts.moduleName}"!\x1b[0m

  src/modules/${opts.moduleName}/services/${opts.serviceName}.ts

Next steps:
  1. Define your input/output schemas
  2. Implement the handler
  3. Run \`pnpm dev\` to test
`);
}

// ── CLI Entry Point ─────────────────────────────────────────────────

const args = process.argv.slice(2);
const positional = args.filter((a) => !a.startsWith("-"));
const moduleName = positional[0];
const serviceName = positional[1];

if (!moduleName || !serviceName) {
  console.log(`
Usage:
  npx tsx scripts/scaffold-service.ts <module-name> <service-name> [options]

Options:
  --route    Also serve it under /api, e.g. --route "GET /tasks/{id}"
  --cron     Run it on a schedule instead (e.g. --cron "0 * * * *")
  --queue    Run it as a queue worker instead (e.g. --queue my-queue)

Examples:
  npx tsx scripts/scaffold-service.ts tasks update-task
  npx tsx scripts/scaffold-service.ts tasks get-task --route "GET /tasks/{id}"
  npx tsx scripts/scaffold-service.ts billing charge --queue billing-jobs
`);
  process.exit(0);
}

if (!NAME_RE.test(moduleName)) {
  error(`Invalid module name "${moduleName}".`);
  process.exit(1);
}
if (!NAME_RE.test(serviceName)) {
  error(`Invalid service name "${serviceName}". Use lowercase letters, numbers, and hyphens.`);
  process.exit(1);
}

// Parse options
const routeIdx = args.indexOf("--route");
let route: ServiceOptions["route"];
if (routeIdx !== -1) {
  const [routeMethod = "", routePath = ""] = (args[routeIdx + 1] ?? "").trim().split(/\s+/);
  if (!VALID_METHODS.includes(routeMethod.toUpperCase() as any) || !routePath.startsWith("/") || routePath.startsWith("/api")) {
    error(`Invalid route "${args[routeIdx + 1] ?? ""}". Use --route "GET /tasks/{id}" (one of ${VALID_METHODS.join(", ")}, path without /api).`);
    process.exit(1);
  }
  route = { method: routeMethod.toUpperCase(), path: routePath };
}
const cronIdx = args.indexOf("--cron");
const cron = cronIdx !== -1 ? args[cronIdx + 1] : undefined;
const queueIdx = args.indexOf("--queue");
const queue = queueIdx !== -1 ? args[queueIdx + 1] : undefined;
if (route && (cron || queue)) {
  error("--route goes with a tool; a --cron or --queue service has no route.");
  process.exit(1);
}

scaffold({ moduleName, serviceName, route, cron, queue });
