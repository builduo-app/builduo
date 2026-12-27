/**
 * `tool()` and `defineTools()` (plan 3.1): the short way to write an MCP tool.
 *
 *   export default defineTools([
 *     tool({
 *       name: "add_invoice",
 *       description: "Record an invoice for a client",
 *       input: z.object({ client: z.string(), amount: z.number().positive() }),
 *       handler: async (input, ctx) => { ... },
 *     }),
 *   ]);
 *
 * A tool is an ordinary service definition exposed over MCP, so modules, REST routes, cron and
 * queues keep working next to it. `defineTools` wraps the list as one module named `tools`.
 */
import { z } from "zod";
import type {
  ApiContentType,
  EnvDeclaration,
  HttpMethod,
  ModuleConfig,
  ServiceContext,
  ServiceDefinition,
  ToolAnnotations,
} from "./types.js";

/** MCP Apps UI for a tool (rendered by clients that support it). */
export interface ToolUi {
  /** "result" (default): render the tool's output; "form": show a form for the input first. */
  mode?: "form" | "result";
  /** Custom HTML for form mode instead of the generated form. */
  customHtml?: string;
}

export interface ToolOptions<
  TInput extends z.ZodObject<z.ZodRawShape>,
  TOutput extends z.ZodObject<z.ZodRawShape> | undefined = undefined,
> {
  /** snake_case verb the model calls: `add_invoice`, `list_overdue`. */
  name: string;
  /** Name people see in clients and directories: `Add invoice`. */
  title?: string;
  /** What the tool does and when to use it; the model reads this to decide. */
  description: string;
  /** The arguments, as a Zod object. Describe fields with `.describe()`. */
  input: TInput;
  /**
   * Optional output schema. When set, clients receive the result as structured content and it
   * is validated against this schema.
   */
  output?: TOutput;
  /**
   * Scopes needed to call the tool, e.g. `["invoices:write"]` (all of them). The gateway refuses
   * calls from people who weren't granted them and hides the tool from their tool list; the app
   * owner grants scopes to people and roles in Builduo. Leave out for a tool everyone may use.
   */
  scopes?: string[];
  /**
   * How careful a client should be: `{ readOnlyHint: true }` for a lookup, `{ destructiveHint: true }`
   * for one that may overwrite or delete. Directories ask for these and for `title`.
   */
  annotations?: ToolAnnotations;
  /** MCP Apps UI: `true` for the default result view, or options. */
  ui?: true | ToolUi;
  /**
   * Also serve the tool as an HTTP route for your own frontend, e.g.
   * `{ method: "GET", path: "/invoices" }` (served at `/api/invoices`). Same handler, input,
   * output, scopes and caller as the tool. Path parameters (`/invoices/{id}`) must be input fields.
   */
  route?: RouteSpec;
  handler: (
    input: z.infer<TInput>,
    ctx: ServiceContext,
  ) => Promise<TOutput extends z.ZodType ? z.infer<TOutput> : unknown>;
}

/** Where a route is served. `path` is written without /api. */
export interface RouteSpec {
  method: HttpMethod;
  path: string;
  /** Body content type for POST/PUT/PATCH — "json" (default) or "multipart" (file uploads). */
  contentType?: ApiContentType;
}

export interface RouteOptions<
  TInput extends z.ZodObject<z.ZodRawShape>,
  TOutput extends z.ZodObject<z.ZodRawShape> | undefined = undefined,
> extends RouteSpec {
  /** snake_case name, unique among the app's tools and routes; the OpenAPI operationId comes from it. */
  name: string;
  /** What the route does; copied into the OpenAPI document. */
  description: string;
  input: TInput;
  output?: TOutput;
  /**
   * No sign-in needed (webhooks called by another service). Public routes are still rate-limited
   * and billed; check the caller yourself (a webhook secret). `ctx.user` is undefined.
   */
  public?: boolean;
  /** Scopes needed to call the route (all of them), as for a tool. Not allowed with `public`. */
  scopes?: string[];
  handler: (
    input: z.infer<TInput>,
    ctx: ServiceContext,
  ) => Promise<TOutput extends z.ZodType ? z.infer<TOutput> : unknown>;
}

/** OAuth scope tokens we accept: `invoices:write`, `crm.read`, ... (no spaces or quotes). */
const SCOPE_NAME = /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,63}$/;
/** Granted to every caller with access; a tool can't require it. */
const BASE_SCOPE = "mcp:tools";

/** Names MCP clients accept: letters, digits, `_` and `-`, up to 64 characters. */
const TOOL_NAME = /^[a-zA-Z0-9_-]{1,64}$/;

const METHODS: readonly HttpMethod[] = ["GET", "POST", "PUT", "PATCH", "DELETE"];
/** `/invoices`, `/invoices/{id}/lines`: lowercase segments or `{param}`s. */
const ROUTE_PATH = /^(\/([a-z0-9][a-z0-9._-]*|\{[a-zA-Z_][a-zA-Z0-9_]*\}))+$/;

function checkName(kind: string, name: string, description: string) {
  if (!TOOL_NAME.test(name)) {
    throw new Error(`${kind}(): "${name}" isn't a valid ${kind} name — use letters, digits, "_" or "-" (e.g. "add_invoice")`);
  }
  if (!description?.trim()) {
    const reader = kind === "tool" ? "the model reads it to decide when to call the tool" : "it goes into the API document";
    throw new Error(`${kind}(): "${name}" needs a description (${reader})`);
  }
}

function checkScopes(kind: string, name: string, scopes: string[] | undefined) {
  for (const scope of scopes ?? []) {
    if (!SCOPE_NAME.test(scope) || scope === BASE_SCOPE) {
      throw new Error(`${kind}(): "${name}" has an invalid scope "${scope}" — use letters, digits and ".:_-", like "invoices:write"`);
    }
  }
}

/** Check a route's method and path against its input schema; returns the http facet's base. */
function checkRoute(kind: string, name: string, spec: RouteSpec, input: z.ZodObject<z.ZodRawShape>) {
  if (!METHODS.includes(spec.method)) {
    throw new Error(`${kind}(): "${name}" has route method "${spec.method}" — use one of ${METHODS.join(", ")}`);
  }
  if (!ROUTE_PATH.test(spec.path)) {
    throw new Error(
      `${kind}(): "${name}" has route path "${spec.path}" — write it without /api, like "/invoices" or "/invoices/{id}"`,
    );
  }
  if (spec.path === "/api" || spec.path.startsWith("/api/")) {
    throw new Error(`${kind}(): "${name}" has route path "${spec.path}" — write it without /api (it is added for you), like "${spec.path.slice(4) || "/items"}"`);
  }
  if (spec.path === "/external" || spec.path.startsWith("/external/")) {
    throw new Error(`${kind}(): "${name}" uses ${spec.path}, but /api/external is reserved for Builduo`);
  }
  const shape = input.shape;
  for (const param of spec.path.match(/\{(\w+)\}/g) ?? []) {
    if (!(param.slice(1, -1) in shape)) {
      throw new Error(`${kind}(): "${name}" route ${spec.path} has ${param}, which isn't a field of its input`);
    }
  }
  if (spec.contentType === "multipart" && !["POST", "PUT", "PATCH"].includes(spec.method)) {
    throw new Error(`${kind}(): "${name}" can only take a multipart body on POST, PUT or PATCH`);
  }
  return { method: spec.method, path: spec.path, ...(spec.contentType ? { contentType: spec.contentType } : {}) };
}

/** Define one MCP tool. Returns a service definition; list it in `defineTools([...])`. */
export function tool<
  TInput extends z.ZodObject<z.ZodRawShape>,
  TOutput extends z.ZodObject<z.ZodRawShape> | undefined = undefined,
>(options: ToolOptions<TInput, TOutput>): ServiceDefinition {
  checkName("tool", options.name, options.description);
  checkScopes("tool", options.name, options.scopes);
  if (options.annotations?.readOnlyHint && options.annotations.destructiveHint) {
    throw new Error(`tool(): "${options.name}" can't be both read-only and destructive`);
  }
  if ((options.route as { public?: unknown } | undefined)?.public) {
    throw new Error(`tool(): "${options.name}" can't have a public route — tools are always called signed in; use route({ public: true })`);
  }
  const ui = options.ui === true ? {} : options.ui;
  const handler = options.handler;
  const route = options.route ? checkRoute("tool", options.name, options.route, options.input) : null;
  return {
    inputSchema: options.input,
    outputSchema: options.output ?? z.unknown(),
    exposure: {
      mcp: {
        name: options.name,
        description: options.description,
        ...(options.title ? { title: options.title } : {}),
        ...(options.annotations ? { annotations: options.annotations } : {}),
        ...(options.output ? { structuredOutput: true } : {}),
        ...(options.scopes?.length ? { scopes: [...new Set(options.scopes)] } : {}),
        ...(ui ? { ui: { enabled: true as const, ...ui } } : {}),
      },
      ...(route ? { http: { name: options.name, description: options.description, ...route } } : {}),
    },
    handler: (ctx, input) => handler(input as z.infer<TInput>, ctx),
  };
}

/**
 * Define an HTTP-only route (served under /api), e.g. a webhook. For a tool that your frontend
 * also calls, use `tool({ route })` instead. List it in `defineTools([...])` next to the tools.
 */
export function route<
  TInput extends z.ZodObject<z.ZodRawShape>,
  TOutput extends z.ZodObject<z.ZodRawShape> | undefined = undefined,
>(options: RouteOptions<TInput, TOutput>): ServiceDefinition {
  checkName("route", options.name, options.description);
  checkScopes("route", options.name, options.scopes);
  if (options.public && options.scopes?.length) {
    throw new Error(`route(): "${options.name}" is public, so it can't require scopes`);
  }
  const handler = options.handler;
  return {
    inputSchema: options.input,
    outputSchema: options.output ?? z.unknown(),
    exposure: {
      http: {
        name: options.name,
        description: options.description,
        ...checkRoute("route", options.name, options, options.input),
        ...(options.public ? { public: true } : {}),
        ...(options.scopes?.length ? { scopes: [...new Set(options.scopes)] } : {}),
      },
    },
    handler: (ctx, input) => handler(input as z.infer<TInput>, ctx),
  };
}

export interface DefineToolsOptions {
  /**
   * Secrets the tools read with `ctx.secrets`, by name → description. Builduo lists missing ones
   * and refuses to deploy until they're set (dashboard or `builduo secrets set NAME`).
   */
  secrets?: Record<string, string>;
  /** Other environment variables, as in a module's `env`. */
  env?: EnvDeclaration[];
}

/** Register tools as the app's `tools` module. Put the result in `modules` in app.config.ts. */
export function defineTools(tools: ServiceDefinition[], options: DefineToolsOptions = {}): ModuleConfig {
  const seen = new Set<string>();
  for (const t of tools) {
    const name = t.exposure.mcp?.name ?? t.exposure.http?.name;
    if (!name) continue;
    if (seen.has(name)) throw new Error(`defineTools(): two tools or routes are named "${name}"`);
    seen.add(name);
  }
  const secrets: EnvDeclaration[] = Object.entries(options.secrets ?? {}).map(([name, description]) => ({
    name,
    type: "secret",
    description,
    required: true,
  }));
  return {
    name: "tools",
    description: "The app's MCP tools",
    env: [...secrets, ...(options.env ?? [])],
    dependencies: [],
    services: tools,
  };
}
