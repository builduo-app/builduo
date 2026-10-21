#!/usr/bin/env npx tsx
/**
 * Project Export Script
 *
 * Exports a full project manifest as JSON including:
 * - Modules with their services (API/OpenAPI, MCP, queues, cron jobs)
 * - Package dependencies (runtime + dev)
 * - Environment variables (.dev.vars.example + module-declared env)
 * - Cloudflare bindings (R2, DO, queues, AI, crons)
 *
 * Uses static file analysis to avoid importing Cloudflare-specific modules.
 *
 * Usage:
 *   npx tsx scripts/export-project.ts              # prints to stdout
 *   npx tsx scripts/export-project.ts --out FILE   # writes to FILE
 *   npx tsx scripts/export-project.ts --pretty     # pretty-printed JSON
 */

import { readFileSync, writeFileSync, existsSync, readdirSync } from "node:fs";
import { resolve, join } from "node:path";
import { parse as jsoncParse } from "jsonc-parser";

const ROOT = resolve(import.meta.dirname, "..");
const MODULES_DIR = join(ROOT, "src", "modules");

// ── Static Extraction Helpers ───────────────────────────────────────

/**
 * Extract the `exposure: { ... }` block from a service file.
 * Uses brace-counting to handle nested objects.
 */
function extractExposureBlock(source: string): Record<string, any> | null {
  const idx = source.indexOf("exposure:");
  if (idx === -1) return null;

  // Find the opening brace after "exposure:"
  const start = source.indexOf("{", idx);
  if (start === -1) return null;

  let depth = 0;
  let end = start;
  for (let i = start; i < source.length; i++) {
    if (source[i] === "{") depth++;
    else if (source[i] === "}") depth--;
    if (depth === 0) {
      end = i + 1;
      break;
    }
  }

  const block = source.slice(start, end);
  return parseObjectLiteral(block);
}

/**
 * Minimal TS object literal → JS object parser.
 * Handles string values, booleans, numbers, arrays, and nested objects.
 */
function parseObjectLiteral(raw: string): Record<string, any> {
  // Normalize: strip comments, convert to JSON-ish
  let s = raw
    .replace(/\/\/.*$/gm, "")           // line comments
    .replace(/\/\*[\s\S]*?\*\//g, "")   // block comments
    .replace(/,\s*([}\]])/g, "$1");     // trailing commas

  // Wrap unquoted keys in quotes
  s = s.replace(/(\{|,)\s*([a-zA-Z_]\w*)\s*:/g, '$1"$2":');

  // Replace single-quoted strings with double-quoted
  s = s.replace(/'([^'\\]*(?:\\.[^'\\]*)*)'/g, '"$1"');

  // Handle `true`, `false`, `undefined` as-is (JSON handles booleans)
  // Remove `as const` type assertions
  s = s.replace(/\s+as\s+(?:const|"[^"]*")/g, "");

  try {
    return JSON.parse(s);
  } catch {
    // Fallback: try to extract key fields with regex
    return extractFieldsManually(raw);
  }
}

function extractFieldsManually(raw: string): Record<string, any> {
  const result: Record<string, any> = {};

  // Extract api block
  const apiMatch = raw.match(/api\s*:\s*\{([^}]*(?:\{[^}]*\}[^}]*)*)\}/);
  if (apiMatch) {
    result.api = {};
    const apiBlock = apiMatch[1];
    const path = apiBlock.match(/path\s*:\s*["']([^"']+)["']/);
    const method = apiBlock.match(/method\s*:\s*["']([^"']+)["']/);
    const desc = apiBlock.match(/description\s*:\s*["']([^"']+)["']/);
    const auth = apiBlock.match(/auth\s*:\s*(true|false)/);
    const perm = apiBlock.match(/permission\s*:\s*["']([^"']+)["']/);
    const transport = apiBlock.match(/transport\s*:\s*["']([^"']+)["']/);
    const tagsMatch = apiBlock.match(/tags\s*:\s*\[([^\]]*)\]/);

    if (path) result.api.path = path[1];
    if (method) result.api.method = method[1];
    if (desc) result.api.description = desc[1];
    if (auth) result.api.auth = auth[1] === "true";
    if (perm) result.api.permission = perm[1];
    if (transport) result.api.transport = transport[1];
    if (tagsMatch) {
      result.api.tags = tagsMatch[1]
        .split(",")
        .map((t: string) => t.trim().replace(/["']/g, ""))
        .filter(Boolean);
    }
  }

  // Extract mcp block
  const mcpMatch = raw.match(/mcp\s*:\s*\{([^}]+)\}/);
  if (mcpMatch) {
    result.mcp = {};
    const mcpBlock = mcpMatch[1];
    const name = mcpBlock.match(/name\s*:\s*["']([^"']+)["']/);
    const desc = mcpBlock.match(/description\s*:\s*["']([^"']+)["']/);
    if (name) result.mcp.name = name[1];
    if (desc) result.mcp.description = desc[1];
  }

  // Extract schedule block
  const schedMatch = raw.match(/schedule\s*:\s*\{([^}]+)\}/);
  if (schedMatch) {
    result.schedule = {};
    const cron = schedMatch[1].match(/cron\s*:\s*["']([^"']+)["']/);
    if (cron) result.schedule.cron = cron[1];
  }

  // Extract queue block
  const queueMatch = raw.match(/queue\s*:\s*\{([^}]+)\}/);
  if (queueMatch) {
    result.queue = {};
    const qBlock = queueMatch[1];
    const name = qBlock.match(/name\s*:\s*["']([^"']+)["']/);
    const batch = qBlock.match(/batchSize\s*:\s*(\d+)/);
    const retries = qBlock.match(/retries\s*:\s*(\d+)/);
    if (name) result.queue.name = name[1];
    if (batch) result.queue.batchSize = Number(batch[1]);
    if (retries) result.queue.retries = Number(retries[1]);
  }

  return result;
}

/**
 * Extract Zod schema shape from source code for a given schema variable.
 * Returns a simplified JSON Schema representation.
 */
function extractZodSchema(source: string, schemaType: "inputSchema" | "outputSchema"): Record<string, any> {
  // Match: inputSchema: z.object({ ... }) or const inputSchema = z.object({ ... })
  const patterns = [
    new RegExp(`${schemaType}\\s*:\\s*z\\.object\\(\\{`, "m"),
    new RegExp(`const\\s+${schemaType}\\s*=\\s*z\\.object\\(\\{`, "m"),
  ];

  let startIdx = -1;
  for (const pat of patterns) {
    const m = pat.exec(source);
    if (m) {
      startIdx = m.index + m[0].length - 1; // point at the opening {
      break;
    }
  }

  if (startIdx === -1) return { type: "object" };

  // Find matching closing brace
  let depth = 0;
  let end = startIdx;
  for (let i = startIdx; i < source.length; i++) {
    if (source[i] === "{") depth++;
    else if (source[i] === "}") depth--;
    if (depth === 0) {
      end = i + 1;
      break;
    }
  }

  const block = source.slice(startIdx, end);
  return parseZodObjectBlock(block);
}

function parseZodObjectBlock(block: string): Record<string, any> {
  const properties: Record<string, any> = {};
  const required: string[] = [];

  // Match field definitions: fieldName: z.type(...)
  const fieldPattern = /(\w+)\s*:\s*z\.(\w+)\(([^)]*)\)([^,}\n]*)/g;
  let match;

  while ((match = fieldPattern.exec(block)) !== null) {
    const [, name, type, args, chain] = match;
    const isOptional = chain.includes(".optional()") || chain.includes(".default(");
    const isNullable = chain.includes(".nullable()");

    let jsonType: any = { type: zodTypeToJsonType(type) };

    if (type === "enum") {
      const enumVals = args.match(/\[([^\]]+)\]/);
      if (enumVals) {
        jsonType = {
          type: "string",
          enum: enumVals[1].split(",").map((v: string) => v.trim().replace(/["']/g, "")),
        };
      }
    }

    if (type === "array") {
      jsonType = { type: "array", items: { type: "object" } };
    }

    if (type === "object") {
      jsonType = { type: "object" };
    }

    if (type === "record") {
      jsonType = { type: "object", additionalProperties: true };
    }

    if (isNullable) jsonType.nullable = true;

    properties[name] = jsonType;
    if (!isOptional) required.push(name);
  }

  return {
    type: "object",
    properties,
    ...(required.length ? { required } : {}),
  };
}

function zodTypeToJsonType(zodType: string): string {
  switch (zodType) {
    case "string": return "string";
    case "number": return "number";
    case "boolean": return "boolean";
    case "array": return "array";
    case "object": return "object";
    case "record": return "object";
    default: return "string";
  }
}

// ── Module Config Parser ────────────────────────────────────────────

interface ModuleInfo {
  name: string;
  description?: string;
  env: { name: string; type: string; description: string; required: boolean }[];
  dependencies: { package: string; version: string }[];
  serviceImports: { varName: string; file: string }[];
}

function parseModuleConfig(source: string, dir: string): ModuleInfo | null {
  const nameMatch = source.match(/name\s*:\s*["']([^"']+)["']/);
  if (!nameMatch) return null;

  const descMatch = source.match(/description\s*:\s*["']([^"']+)["']/);

  // Parse env declarations
  const env: ModuleInfo["env"] = [];
  const envBlockMatch = source.match(/env\s*:\s*\[([\s\S]*?)\]/);
  if (envBlockMatch) {
    const envEntries = envBlockMatch[1].matchAll(/\{([^}]+)\}/g);
    for (const entry of envEntries) {
      const block = entry[1];
      const eName = block.match(/name\s*:\s*["']([^"']+)["']/);
      const eType = block.match(/type\s*:\s*["']([^"']+)["']/);
      const eDesc = block.match(/description\s*:\s*["']([^"']+)["']/);
      const eReq = block.match(/required\s*:\s*(true|false)/);
      if (eName) {
        env.push({
          name: eName[1],
          type: eType?.[1] ?? "string",
          description: eDesc?.[1] ?? "",
          required: eReq?.[1] === "true",
        });
      }
    }
  }

  // Parse dependencies
  const deps: ModuleInfo["dependencies"] = [];
  const depsBlockMatch = source.match(/dependencies\s*:\s*\[([\s\S]*?)\]/);
  if (depsBlockMatch) {
    const depEntries = depsBlockMatch[1].matchAll(/\{([^}]+)\}/g);
    for (const entry of depEntries) {
      const block = entry[1];
      const pkg = block.match(/package\s*:\s*["']([^"']+)["']/);
      const ver = block.match(/version\s*:\s*["']([^"']+)["']/);
      if (pkg) deps.push({ package: pkg[1], version: ver?.[1] ?? "*" });
    }
  }

  // Parse service imports
  const serviceImports: ModuleInfo["serviceImports"] = [];
  const importPattern = /import\s*\{\s*(\w+)\s*\}\s*from\s*["']\.\/services\/([^"']+)["']/g;
  let importMatch;
  while ((importMatch = importPattern.exec(source)) !== null) {
    serviceImports.push({
      varName: importMatch[1],
      file: importMatch[2].replace(/\.js$/, ".ts"),
    });
  }

  return {
    name: nameMatch[1],
    description: descMatch?.[1],
    env,
    dependencies: deps,
    serviceImports,
  };
}

// ── Service Parser ──────────────────────────────────────────────────

interface ServiceExport {
  name: string;
  file: string;
  api?: {
    path: string;
    method: string;
    description?: string;
    tags?: string[];
    transport?: string;
    auth?: boolean;
    permission?: string;
  };
  openapi?: Record<string, any>;
  mcp?: { name: string; description: string };
  queue?: { name: string; batchSize?: number; retries?: number };
  schedule?: { cron: string };
}

function parseServiceFile(source: string, filePath: string): ServiceExport | null {
  const exposure = extractExposureBlock(source);
  if (!exposure) return null;

  const fileName = filePath.split("/").pop()?.replace(".ts", "") ?? "unknown";
  const name = exposure.mcp?.name ?? exposure.api?.path?.split("/").pop() ?? fileName;

  const result: ServiceExport = { name, file: filePath };

  if (exposure.api) {
    result.api = exposure.api;
    result.openapi = buildOpenApiOperation(source, exposure.api, fileName);
  }
  if (exposure.mcp) result.mcp = exposure.mcp;
  if (exposure.queue) result.queue = exposure.queue;
  if (exposure.schedule) result.schedule = exposure.schedule;

  return result;
}

function buildOpenApiOperation(
  source: string,
  api: ServiceExport["api"] & {},
  operationId: string,
): Record<string, any> {
  const inputSchema = extractZodSchema(source, "inputSchema");
  const outputSchema = extractZodSchema(source, "outputSchema");

  const op: Record<string, any> = {
    operationId,
    method: api.method,
    path: api.path,
    summary: api.description,
    tags: api.tags,
    responses: {
      "200": {
        description: "Successful response",
        content: { "application/json": { schema: outputSchema } },
      },
    },
  };

  if (["POST", "PUT", "PATCH"].includes(api.method)) {
    const hasFields = Object.keys(inputSchema.properties ?? {}).length > 0;
    if (hasFields) {
      op.requestBody = {
        content: { "application/json": { schema: inputSchema } },
      };
    }
  }

  if (api.auth) {
    op.security = [{ bearerAuth: [] }];
  }

  return op;
}

// ── Discovery ───────────────────────────────────────────────────────

interface ModuleExport {
  name: string;
  description?: string;
  env: ModuleInfo["env"];
  dependencies: ModuleInfo["dependencies"];
  services: ServiceExport[];
}

function discoverModules(): ModuleExport[] {
  const moduleDirs = readdirSync(MODULES_DIR, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name);

  const modules: ModuleExport[] = [];

  for (const dir of moduleDirs) {
    const configPath = join(MODULES_DIR, dir, "module.config.ts");
    if (!existsSync(configPath)) continue;

    const configSource = readFileSync(configPath, "utf-8");
    const info = parseModuleConfig(configSource, dir);
    if (!info) continue;

    const services: ServiceExport[] = [];

    for (const imp of info.serviceImports) {
      const svcPath = join(MODULES_DIR, dir, "services", imp.file);
      if (!existsSync(svcPath)) continue;

      const svcSource = readFileSync(svcPath, "utf-8");
      const svc = parseServiceFile(svcSource, `src/modules/${dir}/services/${imp.file}`);
      if (svc) services.push(svc);
    }

    modules.push({
      name: info.name,
      description: info.description,
      env: info.env,
      dependencies: info.dependencies,
      services,
    });
  }

  return modules;
}

// ── Package.json ────────────────────────────────────────────────────

function readPackageJson() {
  const raw = readFileSync(join(ROOT, "package.json"), "utf-8");
  const pkg = JSON.parse(raw);
  return {
    dependencies: pkg.dependencies ?? {},
    devDependencies: pkg.devDependencies ?? {},
  };
}

// ── Environment Variables ───────────────────────────────────────────

function readExampleEnv(): string[] {
  const examplePath = join(ROOT, ".dev.vars.example");
  if (!existsSync(examplePath)) return [];

  return readFileSync(examplePath, "utf-8")
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith("#"))
    .map((l) => l.split("=")[0]);
}

// ── Wrangler Config ─────────────────────────────────────────────────

function readWranglerConfig() {
  const wranglerPath = join(ROOT, "wrangler.jsonc");
  if (!existsSync(wranglerPath)) {
    return { durableObjects: [], r2Buckets: [], queues: { producers: [], consumers: [] }, crons: [], ai: false };
  }

  const raw = readFileSync(wranglerPath, "utf-8");
  const config = jsoncParse(raw);

  return {
    durableObjects: (config.durable_objects?.bindings ?? []).map((b: any) => ({
      name: b.name,
      className: b.class_name,
    })),
    r2Buckets: (config.r2_buckets ?? []).map((b: any) => ({
      binding: b.binding,
      bucketName: b.bucket_name,
    })),
    queues: {
      producers: (config.queues?.producers ?? []).map((p: any) => ({
        binding: p.binding,
        queue: p.queue,
      })),
      consumers: (config.queues?.consumers ?? []).map((c: any) => ({
        queue: c.queue,
      })),
    },
    crons: config.triggers?.crons ?? [],
    ai: !!config.ai,
  };
}

// ── Feature Flags ───────────────────────────────────────────────────

/**
 * Read the `features` object from src/app.config.ts so the dashboard knows
 * which subsystems (auth, rbac, mcp, chat, externalApi) a project exposes.
 */
function readFeatures(): Record<string, boolean> {
  const configPath = join(ROOT, "src", "app.config.ts");
  if (!existsSync(configPath)) return {};
  const source = readFileSync(configPath, "utf-8");

  // Match the first `features` object literal (the runtime const, not the type).
  const idx = source.search(/features\s*=\s*\{/);
  if (idx === -1) return {};
  const start = source.indexOf("{", idx);
  let depth = 0;
  let end = start;
  for (let i = start; i < source.length; i++) {
    if (source[i] === "{") depth++;
    else if (source[i] === "}") depth--;
    if (depth === 0) { end = i + 1; break; }
  }

  const parsed = parseObjectLiteral(source.slice(start, end));
  // Keep only boolean flags — the parser tolerates other junk.
  const features: Record<string, boolean> = {};
  for (const [k, v] of Object.entries(parsed)) {
    if (typeof v === "boolean") features[k] = v;
  }
  return features;
}

// ── Aggregate ───────────────────────────────────────────────────────

/** Modules excluded from the public OpenAPI spec */
const HIDDEN_MODULES = new Set(["external"]);

function buildOpenApiSpec(modules: ModuleExport[]) {
  const paths: Record<string, Record<string, unknown>> = {};

  for (const mod of modules) {
    if (HIDDEN_MODULES.has(mod.name)) continue;
    for (const svc of mod.services) {
      if (!svc.openapi) continue;
      const { path, method, ...rest } = svc.openapi;
      if (!paths[path]) paths[path] = {};
      paths[path][method.toLowerCase()] = rest;
    }
  }

  return {
    openapi: "3.0.3",
    info: { title: "buildee API", version: "1.0.0" },
    paths,
  };
}

function collectMcpTools(modules: ModuleExport[]) {
  const tools: { name: string; description: string }[] = [];
  for (const mod of modules) {
    for (const svc of mod.services) {
      if (svc.mcp) tools.push(svc.mcp);
    }
  }
  return tools;
}

function collectEnv(modules: ModuleExport[]) {
  const declared: { name: string; type: string; description: string; required: boolean; module: string }[] = [];
  for (const mod of modules) {
    for (const e of mod.env) {
      declared.push({ ...e, module: mod.name });
    }
  }
  return { declared, example: readExampleEnv() };
}

// ── Main ────────────────────────────────────────────────────────────

function main() {
  const args = process.argv.slice(2);
  const pretty = args.includes("--pretty");
  const outIdx = args.indexOf("--out");
  const outFile = outIdx !== -1 ? args[outIdx + 1] : undefined;

  const modules = discoverModules();
  const publicModules = modules.filter((m) => !HIDDEN_MODULES.has(m.name));
  const packages = readPackageJson();
  const env = collectEnv(modules);
  const cloudflare = readWranglerConfig();

  const result = {
    name: "buildee",
    generatedAt: new Date().toISOString(),
    features: readFeatures(),
    modules: publicModules,
    packages,
    env,
    cloudflare,
    openapi: buildOpenApiSpec(modules),
    mcp: { tools: collectMcpTools(modules) },
  };

  const json = JSON.stringify(result, null, pretty ? 2 : undefined);

  if (outFile) {
    const outPath = resolve(ROOT, outFile);
    writeFileSync(outPath, json, "utf-8");
    console.log(`✔ Project export written to ${outFile}`);
  } else {
    console.log(json);
  }
}

main();
