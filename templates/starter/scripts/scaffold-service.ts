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
 *   --method   HTTP method (GET, POST, PUT, PATCH, DELETE)  default: POST
 *   --mcp      Also expose as an MCP tool
 *   --cron     Expose as a scheduled cron job (e.g. --cron "0 * * * *")
 *   --queue    Expose as a queue worker (e.g. --queue my-queue)
 *   --ws       Use WebSocket transport instead of HTTP
 *
 * Examples:
 *   npx tsx scripts/scaffold-service.ts tasks update-task
 *   npx tsx scripts/scaffold-service.ts tasks get-task --method GET --mcp
 *   npx tsx scripts/scaffold-service.ts billing charge --method POST --queue billing-jobs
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
  method: string;
  mcp: boolean;
  cron?: string;
  queue?: string;
  ws: boolean;
}

function serviceTemplate(opts: ServiceOptions): string {
  const camel = toCamelCase(opts.serviceName);
  const snake = toSnakeCase(opts.serviceName);
  const apiPath = `/api/${opts.moduleName}/${opts.serviceName.replace(/-/g, "-")}`;
  const tag = opts.moduleName;
  const permission = `${opts.moduleName}:${snake.replace(/_/g, "-")}`;

  // Build exposure object
  const exposureParts: string[] = [];

  // API exposure
  const transport = opts.ws ? `\n      transport: "websocket",` : "";
  exposureParts.push(`    api: {
      path: "${apiPath}",
      method: "${opts.method}",
      description: "TODO: describe ${opts.serviceName}",
      tags: ["${tag}"],
      auth: true,
      permission: "${permission}",${transport}
    }`);

  // MCP exposure (always included — visibility controlled by mcpTools allowlist in app.config.ts)
  exposureParts.push(`    mcp: {
      name: "${snake}",
      description: "TODO: describe ${opts.serviceName} for MCP",
    }`);

  // Cron exposure
  if (opts.cron) {
    exposureParts.push(`    schedule: {
      cron: "${opts.cron}",
    }`);
  }

  // Queue exposure
  if (opts.queue) {
    exposureParts.push(`    queue: {
      name: "${opts.queue}",
      batchSize: 10,
      retries: 3,
    }`);
  }

  const exposureBlock = exposureParts.join(",\n");

  // WebSocket handler block
  const wsBlock = opts.ws
    ? `
  websocket: {
    onMessage: async (_ctx, ws, message) => {
      // TODO: handle incoming WebSocket messages
      ws.send(JSON.stringify({ echo: String(message) }));
    },
    onOpen: async (_ctx, _ws) => {
      // TODO: handle connection open
    },
    onClose: async (_ctx, _ws, _code, _reason, _wasClean) => {
      // TODO: handle connection close
    },
  },`
    : "";

  return `import { defineService } from "@buildee/framework";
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
${exposureBlock},
  },
  handler: async (_ctx, _input) => {
    // TODO: implement ${opts.serviceName}
    return { success: true };
  },${wsBlock}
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
  --method   HTTP method (GET, POST, PUT, PATCH, DELETE)  default: POST
  --mcp      Also expose as an MCP tool
  --cron     Expose as a scheduled cron job (e.g. --cron "0 * * * *")
  --queue    Expose as a queue worker (e.g. --queue my-queue)
  --ws       Use WebSocket transport instead of HTTP

Examples:
  npx tsx scripts/scaffold-service.ts tasks update-task
  npx tsx scripts/scaffold-service.ts tasks get-task --method GET --mcp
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
const methodIdx = args.indexOf("--method");
const method = methodIdx !== -1 ? (args[methodIdx + 1]?.toUpperCase() ?? "POST") : "POST";
if (!VALID_METHODS.includes(method as any)) {
  error(`Invalid method "${method}". Must be one of: ${VALID_METHODS.join(", ")}`);
  process.exit(1);
}

const mcp = args.includes("--mcp");
const ws = args.includes("--ws");

const cronIdx = args.indexOf("--cron");
const cron = cronIdx !== -1 ? args[cronIdx + 1] : undefined;

const queueIdx = args.indexOf("--queue");
const queue = queueIdx !== -1 ? args[queueIdx + 1] : undefined;

scaffold({ moduleName, serviceName, method, mcp, cron, queue, ws });
