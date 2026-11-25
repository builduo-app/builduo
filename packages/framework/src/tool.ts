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
import type { EnvDeclaration, ModuleConfig, ServiceContext, ServiceDefinition } from "./types.js";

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
  /** MCP Apps UI: `true` for the default result view, or options. */
  ui?: true | ToolUi;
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

/** Define one MCP tool. Returns a service definition; list it in `defineTools([...])`. */
export function tool<
  TInput extends z.ZodObject<z.ZodRawShape>,
  TOutput extends z.ZodObject<z.ZodRawShape> | undefined = undefined,
>(options: ToolOptions<TInput, TOutput>): ServiceDefinition {
  if (!TOOL_NAME.test(options.name)) {
    throw new Error(
      `tool(): "${options.name}" isn't a valid tool name — use letters, digits, "_" or "-" (e.g. "add_invoice")`,
    );
  }
  if (!options.description?.trim()) {
    throw new Error(`tool(): "${options.name}" needs a description (the model reads it to decide when to call the tool)`);
  }
  for (const scope of options.scopes ?? []) {
    if (!SCOPE_NAME.test(scope) || scope === BASE_SCOPE) {
      throw new Error(
        `tool(): "${options.name}" has an invalid scope "${scope}" — use letters, digits and ".:_-", like "invoices:write"`,
      );
    }
  }
  const ui = options.ui === true ? {} : options.ui;
  const handler = options.handler;
  return {
    inputSchema: options.input,
    outputSchema: options.output ?? z.unknown(),
    exposure: {
      mcp: {
        name: options.name,
        description: options.description,
        ...(options.output ? { structuredOutput: true } : {}),
        ...(options.scopes?.length ? { scopes: [...new Set(options.scopes)] } : {}),
        ...(ui ? { ui: { enabled: true as const, ...ui } } : {}),
      },
    },
    handler: (ctx, input) => handler(input as z.infer<TInput>, ctx),
  };
}

export interface DefineToolsOptions {
  /**
   * Secrets the tools read with `ctx.secrets`, by name → description. Builduo lists missing ones
   * and refuses to deploy until they're set (dashboard or `buildee secrets set NAME`).
   */
  secrets?: Record<string, string>;
  /** Other environment variables, as in a module's `env`. */
  env?: EnvDeclaration[];
}

/** Register tools as the app's `tools` module. Put the result in `modules` in app.config.ts. */
export function defineTools(tools: ServiceDefinition[], options: DefineToolsOptions = {}): ModuleConfig {
  const seen = new Set<string>();
  for (const t of tools) {
    const name = t.exposure.mcp?.name;
    if (!name) continue;
    if (seen.has(name)) throw new Error(`defineTools(): two tools are named "${name}"`);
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
