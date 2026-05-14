import { DurableObject } from "cloudflare:workers";
import type { ServiceContext, ServiceDefinition } from "./types.js";
import type { AuthUser, BetterAuthAPI } from "./auth.js";
import {
  buildToolDefinitions,
  parseToolArguments,
  executeToolCall,
  conversationToAIMessages,
} from "./orchestrator-helpers.js";
import type {
  ConversationMessage,
  ToolCall,
  ToolResult,
  AIToolDefinition,
  OrchestratorConfig,
} from "./orchestrator-helpers.js";

// Re-export helpers and types so existing imports from orchestrator.ts still work
export {
  buildToolDefinitions,
  parseToolArguments,
  executeToolCall,
  conversationToAIMessages,
} from "./orchestrator-helpers.js";
export type {
  ConversationMessage,
  ToolCall,
  ToolResult,
  AIToolDefinition,
  OrchestratorConfig,
} from "./orchestrator-helpers.js";

/** Shape of a tool call returned by Workers AI */
interface AIToolCallResponse {
  id?: string;
  function: {
    name: string;
    arguments: string | Record<string, unknown>;
  };
}

/** Workers AI chat message format */
interface AIChatMessage {
  role: "user" | "assistant" | "tool" | "system";
  content: string;
  tool_call_id?: string;
  tool_calls?: AIToolCallResponse[];
}

const DEFAULT_MODEL = "@cf/meta/llama-3.1-70b-instruct";
const DEFAULT_SYSTEM_PROMPT =
  "You are a helpful AI assistant. You have access to tools that can help you accomplish tasks. Use them when appropriate to fulfill user requests.";
const DEFAULT_MAX_TOOL_ROUNDS = 10;

// ── AIOrchestratorDO ────────────────────────────────────────────────

export class AIOrchestratorDO extends DurableObject<CloudflareBindings> {
  private conversationHistory: ConversationMessage[] = [];
  private toolDefinitions: AIToolDefinition[] = [];
  private mcpServices: ServiceDefinition[] = [];
  private config: OrchestratorConfig = {};
  private initialized = false;
  private authenticatedUser: AuthUser | null = null;

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);

    if (request.method === "POST" && url.pathname.endsWith("/configure")) {
      return this.handleConfigure(request);
    }

    // HTTP-based chat endpoint for synchronous request/response (e.g. Telegram)
    if (request.method === "POST" && url.pathname.endsWith("/chat")) {
      return this.handleHttpChat(request);
    }

    const upgradeHeader = request.headers.get("Upgrade");
    if (upgradeHeader?.toLowerCase() === "websocket") {
      await this.ensureInitialized();

      if (this.config.auth) {
        const session = await (this.config.auth as BetterAuthAPI).getSession({
          headers: request.headers,
        });

        if (!session?.user) {
          return Response.json(
            { error: "UNAUTHORIZED", message: "Authentication required" },
            { status: 401 },
          );
        }

        this.authenticatedUser = session.user;
      }

      return this.handleWebSocketUpgrade();
    }

    return new Response("Expected WebSocket, POST /configure, or POST /chat", {
      status: 400,
    });
  }

  private async handleConfigure(request: Request): Promise<Response> {
    try {
      const body = (await request.json()) as {
        tools?: AIToolDefinition[];
        config?: OrchestratorConfig;
      };

      if (body.tools) {
        this.toolDefinitions = body.tools;
        await this.ctx.storage.put("toolDefinitions", body.tools);
      }

      if (body.config) {
        const auth = body.config.auth ?? this.config.auth;
        this.config = { ...this.config, ...body.config, auth };
        const { auth: _auth, ...serializableConfig } = this.config;
        await this.ctx.storage.put("config", serializableConfig);
      }

      return Response.json({ ok: true });
    } catch {
      return Response.json({ error: "Invalid configuration" }, { status: 400 });
    }
  }

  /**
   * Handle a synchronous HTTP chat request.
   * Accepts { content: string } and returns { content: string } with the
   * AI response after processing any tool calls.
   */
  private async handleHttpChat(request: Request): Promise<Response> {
    await this.ensureInitialized();

    try {
      const body = (await request.json()) as { content?: string };
      const content = body?.content;

      if (!content || typeof content !== "string") {
        return Response.json(
          { error: "Missing or invalid 'content' field" },
          { status: 400 },
        );
      }

      const model = this.config.model ?? DEFAULT_MODEL;
      const maxRounds = this.config.maxToolRounds ?? DEFAULT_MAX_TOOL_ROUNDS;

      this.conversationHistory.push({
        role: "user",
        content,
        timestamp: new Date().toISOString(),
      });

      let rounds = 0;

      while (rounds < maxRounds) {
        rounds++;

        const systemMessage: AIChatMessage = {
          role: "system",
          content: this.config.systemPrompt ?? DEFAULT_SYSTEM_PROMPT,
        };
        const aiMessages = [systemMessage, ...conversationToAIMessages(this.conversationHistory)];
        const aiResponse = await this.callWorkersAI(model, aiMessages);

        if (aiResponse.toolCalls && aiResponse.toolCalls.length > 0) {
          this.conversationHistory.push({
            role: "assistant",
            content: aiResponse.content || "",
            toolCalls: aiResponse.toolCalls,
            timestamp: new Date().toISOString(),
          });

          const toolResults = await this.executeToolCalls(aiResponse.toolCalls);

          this.conversationHistory.push({
            role: "tool",
            content: "",
            toolResults,
            timestamp: new Date().toISOString(),
          });

          continue;
        }

        // Final text response
        this.conversationHistory.push({
          role: "assistant",
          content: aiResponse.content,
          timestamp: new Date().toISOString(),
        });

        await this.ctx.storage.put("conversationHistory", this.conversationHistory);
        return Response.json({ content: aiResponse.content });
      }

      // Reached max rounds
      const fallbackMsg = "I've reached the maximum number of tool calls for this request. Here's what I've done so far based on the tool results above.";
      this.conversationHistory.push({ role: "assistant", content: fallbackMsg, timestamp: new Date().toISOString() });
      await this.ctx.storage.put("conversationHistory", this.conversationHistory);
      return Response.json({ content: fallbackMsg });
    } catch (err) {
      await this.ctx.storage.put("conversationHistory", this.conversationHistory);
      const errorMessage = err instanceof Error ? err.message : "An unexpected error occurred";
      console.error("Orchestrator HTTP chat error:", errorMessage);
      return Response.json({ error: errorMessage }, { status: 500 });
    }
  }

  private handleWebSocketUpgrade(): Response {
    const pair = new WebSocketPair();
    const [client, server] = [pair[0], pair[1]];
    this.ctx.acceptWebSocket(server);
    return new Response(null, { status: 101, webSocket: client });
  }

  private async ensureInitialized(): Promise<void> {
    if (this.initialized) return;

    const stored = await this.ctx.storage.get<ConversationMessage[]>("conversationHistory");
    if (stored) this.conversationHistory = stored;

    const storedTools = await this.ctx.storage.get<AIToolDefinition[]>("toolDefinitions");
    if (storedTools) this.toolDefinitions = storedTools;

    const storedConfig = await this.ctx.storage.get<OrchestratorConfig>("config");
    if (storedConfig) this.config = storedConfig;

    this.initialized = true;
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    await this.ensureInitialized();

    const text = typeof message === "string" ? message : new TextDecoder().decode(message);

    let parsed: { type?: string; content?: string };
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = { type: "chat", content: text };
    }

    if (parsed.type === "chat" || parsed.content) {
      await this.handleChatMessage(ws, parsed.content ?? text);
    } else {
      ws.send(JSON.stringify({
        type: "error",
        error: "Unknown message type. Send { type: 'chat', content: '...' }",
      }));
    }
  }

  private async handleChatMessage(ws: WebSocket, content: string): Promise<void> {
    const model = this.config.model ?? DEFAULT_MODEL;
    const maxRounds = this.config.maxToolRounds ?? DEFAULT_MAX_TOOL_ROUNDS;

    this.conversationHistory.push({
      role: "user",
      content,
      timestamp: new Date().toISOString(),
    });

    try {
      let rounds = 0;

      while (rounds < maxRounds) {
        rounds++;

        const systemMessage: AIChatMessage = {
          role: "system",
          content: this.config.systemPrompt ?? DEFAULT_SYSTEM_PROMPT,
        };
        const aiMessages = [systemMessage, ...conversationToAIMessages(this.conversationHistory)];
        const aiResponse = await this.callWorkersAI(model, aiMessages);

        if (aiResponse.toolCalls && aiResponse.toolCalls.length > 0) {
          this.conversationHistory.push({
            role: "assistant",
            content: aiResponse.content || "",
            toolCalls: aiResponse.toolCalls,
            timestamp: new Date().toISOString(),
          });

          const toolResults = await this.executeToolCalls(aiResponse.toolCalls);

          this.conversationHistory.push({
            role: "tool",
            content: "",
            toolResults,
            timestamp: new Date().toISOString(),
          });

          ws.send(JSON.stringify({ type: "tool_execution", toolCalls: aiResponse.toolCalls, toolResults }));
          continue;
        }

        this.conversationHistory.push({
          role: "assistant",
          content: aiResponse.content,
          timestamp: new Date().toISOString(),
        });

        await this.ctx.storage.put("conversationHistory", this.conversationHistory);
        ws.send(JSON.stringify({ type: "response", content: aiResponse.content }));
        return;
      }

      const fallbackMsg = "I've reached the maximum number of tool calls for this request. Here's what I've done so far based on the tool results above.";
      this.conversationHistory.push({ role: "assistant", content: fallbackMsg, timestamp: new Date().toISOString() });
      await this.ctx.storage.put("conversationHistory", this.conversationHistory);
      ws.send(JSON.stringify({ type: "response", content: fallbackMsg }));
    } catch (err) {
      await this.ctx.storage.put("conversationHistory", this.conversationHistory);
      const errorMessage = err instanceof Error ? err.message : "An unexpected error occurred";
      console.error("Orchestrator error:", errorMessage);
      ws.send(JSON.stringify({ type: "error", error: `I encountered an error processing your request: ${errorMessage}` }));
    }
  }

  private async callWorkersAI(
    model: string,
    messages: AIChatMessage[],
  ): Promise<{ content: string; toolCalls?: ToolCall[] }> {
    const aiParams: Record<string, unknown> = { messages };
    if (this.toolDefinitions.length > 0) aiParams.tools = this.toolDefinitions;

    const response = (await this.env.AI.run(model as BaseAiTextGenerationModels, aiParams as AiTextGenerationInput)) as
      | string
      | { response?: string; tool_calls?: AIToolCallResponse[] };

    if (typeof response === "string") return { content: response };

    const toolCalls = response.tool_calls?.map((tc, index) => ({
      id: tc.id ?? `call_${Date.now()}_${index}`,
      name: tc.function.name,
      arguments: parseToolArguments(tc.function.arguments),
    }));

    return {
      content: response.response ?? "",
      toolCalls: toolCalls?.length ? toolCalls : undefined,
    };
  }

  private async executeToolCalls(toolCalls: ToolCall[]): Promise<ToolResult[]> {
    const results: ToolResult[] = [];

    for (const toolCall of toolCalls) {
      try {
        if (this.mcpServices.length > 0) {
          const serviceCtx = this.buildServiceContext();
          results.push(await executeToolCall(toolCall, this.mcpServices, serviceCtx));
          continue;
        }
        results.push({
          toolCallId: toolCall.id,
          result: null,
          error: `Tool "${toolCall.name}" is registered but no handler is available in this context.`,
        });
      } catch (err) {
        results.push({
          toolCallId: toolCall.id,
          result: null,
          error: err instanceof Error ? err.message : "Tool execution failed",
        });
      }
    }

    return results;
  }

  private buildServiceContext(): ServiceContext {
    return {
      db: null,
      r2: this.env.R2_BUCKET,
      ai: this.env.AI,
      env: this.env,
      user: this.authenticatedUser ?? undefined,
      waitUntil: (p: Promise<unknown>) => this.ctx.waitUntil(p),
      enqueue: async <T>(queueName: string, payload: T): Promise<void> => {
        const queue = (this.env as Record<string, unknown>)[queueName] as Queue | undefined;
        if (!queue) throw new Error(`Queue binding "${queueName}" not found in environment`);

        const scriptName = (this.env as Record<string, unknown>)["WORKER_NAME"] as string | undefined;
        if (!scriptName) {
          throw new Error(
            'WORKER_NAME environment variable is required for queue dispatch. ' +
            'Set it to this worker\'s script name in the dispatch namespace.',
          );
        }

        await queue.send({ scriptName, handler: queueName, payload });
      },
    };
  }

  setServices(services: ServiceDefinition[]): void {
    this.mcpServices = services;
    this.toolDefinitions = buildToolDefinitions(services);
  }

  setAuth(auth: BetterAuthAPI): void {
    this.config = { ...this.config, auth };
  }

  async webSocketClose(ws: WebSocket, code: number, reason: string, wasClean: boolean): Promise<void> {
    console.log(`WebSocket closed: code=${code}, reason="${reason}", wasClean=${wasClean}`);
  }

  async webSocketError(ws: WebSocket, error: unknown): Promise<void> {
    console.error(`WebSocket error: ${error instanceof Error ? error.message : "Unknown WebSocket error"}`);
  }
}
