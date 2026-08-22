/**
 * Orchestrator helper types and pure functions.
 *
 * Separated from orchestrator.ts so they can be imported without
 * pulling in `cloudflare:workers` (which is only available in the
 * Cloudflare Workers runtime).
 */
import type { ServiceContext, ServiceDefinition } from "./types.js";

// ── Data Models ─────────────────────────────────────────────────────

export interface ConversationMessage {
  role: "user" | "assistant" | "tool";
  content: string;
  toolCalls?: ToolCall[];
  toolResults?: ToolResult[];
  timestamp: string;
}

export interface ToolCall {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
}

export interface ToolResult {
  toolCallId: string;
  result: unknown;
  error?: string;
}

/** Tool definition sent to Workers AI */
export interface AIToolDefinition {
  type: "function";
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  };
  /** UI metadata — present when the tool is an MCP App */
  _meta?: {
    ui?: { mode: "form" | "result" };
    /** When true, this tool accepts file uploads (service has contentType: 'multipart') */
    file?: boolean;
  };
}

/** Configuration for the orchestrator */
export interface OrchestratorConfig {
  model?: string;
  systemPrompt?: string;
  maxToolRounds?: number;
  auth?: { getSession: (ctx: { headers: Headers }) => Promise<unknown> };
}

// ── Helper: Build tool definitions from registry ────────────────────

/**
 * Convert MCP-registered services into Workers AI tool definitions.
 * Exported for testability.
 */
export function buildToolDefinitions(
  mcpServices: ServiceDefinition[],
): AIToolDefinition[] {
  return mcpServices.map((service) => {
    const mcp = service.exposure.mcp!;
    const parameters = zodToJsonSchema(service.inputSchema);
    const uiMode = mcp.ui?.enabled ? (mcp.ui.mode ?? "result") : undefined;
    const acceptsFile = service.exposure.api?.contentType === "multipart";

    const meta: Record<string, unknown> = {};
    if (uiMode) meta.ui = { mode: uiMode };
    if (acceptsFile) meta.file = true;

    return {
      type: "function" as const,
      function: {
        name: mcp.name,
        description: mcp.description,
        parameters,
      },
      ...(Object.keys(meta).length > 0 ? { _meta: meta } : {}),
    };
  });
}

/**
 * Minimal Zod → JSON Schema conversion for Workers AI tool parameters.
 */
function zodToJsonSchema(schema: unknown): Record<string, unknown> {
  const s = schema as Record<string, unknown>;
  if (s && typeof s === "object" && "shape" in s) {
    const shape = s.shape as Record<string, unknown>;
    const properties: Record<string, unknown> = {};
    const required: string[] = [];

    for (const [key, fieldSchema] of Object.entries(shape)) {
      properties[key] = describeZodField(fieldSchema);
      if (!isOptionalField(fieldSchema)) {
        required.push(key);
      }
    }

    return {
      type: "object",
      properties,
      ...(required.length > 0 ? { required } : {}),
    };
  }

  return { type: "object" };
}

function describeZodField(field: unknown): Record<string, unknown> {
  const f = field as Record<string, unknown>;
  if (!f || typeof f !== "object") return { type: "string" };

  const def = f._def as Record<string, unknown> | undefined;
  const defType = def?.type as string | undefined;

  if (defType === "optional" || defType === "default") {
    return describeZodField(def?.innerType);
  }

  const typeName = def?.typeName as string | undefined;

  if (typeName === "ZodOptional" || typeName === "ZodDefault") {
    return describeZodField(def?.innerType);
  }

  switch (defType ?? typeName) {
    case "string":
    case "ZodString":
      return { type: "string" };
    case "number":
    case "ZodNumber":
      return { type: "number" };
    case "boolean":
    case "ZodBoolean":
      return { type: "boolean" };
    case "array":
    case "ZodArray":
      return { type: "array", items: describeZodField(def?.type === "array" ? def?.element : def?.type) };
    default:
      return { type: "string" };
  }
}

function isOptionalField(field: unknown): boolean {
  const f = field as Record<string, unknown>;
  if (!f || typeof f !== "object") return false;
  const def = f._def as Record<string, unknown> | undefined;
  return (
    def?.type === "optional" ||
    def?.typeName === "ZodOptional" ||
    def?.type === "default" ||
    def?.typeName === "ZodDefault"
  );
}

// ── Helper: Parse tool call arguments ───────────────────────────────

export function parseToolArguments(
  args: string | Record<string, unknown>,
): Record<string, unknown> {
  if (typeof args === "string") {
    try {
      return JSON.parse(args) as Record<string, unknown>;
    } catch {
      return {};
    }
  }
  return args;
}

// ── Helper: Execute a single tool call ──────────────────────────────

export async function executeToolCall(
  toolCall: ToolCall,
  mcpServices: ServiceDefinition[],
  serviceContext: ServiceContext,
): Promise<ToolResult> {
  const service = mcpServices.find(
    (s) => s.exposure.mcp?.name === toolCall.name,
  );

  if (!service) {
    return {
      toolCallId: toolCall.id,
      result: null,
      error: `Unknown tool: ${toolCall.name}`,
    };
  }

  try {
    const parseResult = await service.inputSchema.safeParseAsync(
      toolCall.arguments,
    );

    if (!parseResult.success) {
      return {
        toolCallId: toolCall.id,
        result: null,
        error: `Validation error: ${parseResult.error.message}`,
      };
    }

    const result = await service.handler(serviceContext, parseResult.data);
    return {
      toolCallId: toolCall.id,
      result,
    };
  } catch (err) {
    console.error(`[Tool Error] ${toolCall.name}:`, err);
    const message =
      err instanceof Error ? err.message : "An unexpected error occurred";
    return {
      toolCallId: toolCall.id,
      result: null,
      error: message,
    };
  }
}

// ── Helper: Convert conversation to AI messages ─────────────────────

/** Workers AI chat message format */
interface AIChatMessage {
  role: "user" | "assistant" | "tool" | "system";
  content: string;
  tool_call_id?: string;
  tool_calls?: { id?: string; function: { name: string; arguments: string | Record<string, unknown> } }[];
}

export function conversationToAIMessages(
  messages: ConversationMessage[],
): AIChatMessage[] {
  const aiMessages: AIChatMessage[] = [];

  for (const msg of messages) {
    if (msg.role === "tool" && msg.toolResults) {
      for (const tr of msg.toolResults) {
        aiMessages.push({
          role: "tool",
          content: tr.error
            ? JSON.stringify({ error: tr.error })
            : JSON.stringify(tr.result),
          tool_call_id: tr.toolCallId,
        });
      }
    } else if (msg.role === "assistant" && msg.toolCalls?.length) {
      aiMessages.push({
        role: "assistant",
        content: msg.content || "",
        tool_calls: msg.toolCalls.map((tc) => ({
          id: tc.id,
          function: {
            name: tc.name,
            arguments: JSON.stringify(tc.arguments),
          },
        })),
      });
    } else {
      aiMessages.push({
        role: msg.role,
        content: msg.content,
      });
    }
  }

  return aiMessages;
}
