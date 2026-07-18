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

/**
 * Workers AI returns different response shapes depending on the model:
 *
 * - Hermes-style models: { response: string, tool_calls: [{ name, arguments }] }
 * - OpenAI-compatible models (kimi, etc): { choices: [{ message: { content, tool_calls } }] }
 * - Simple string response
 *
 * This interface covers the OpenAI chat completion format.
 */
interface OpenAIChatCompletion {
  choices?: Array<{
    message: {
      content?: string | null;
      role?: string;
      tool_calls?: Array<{
        id?: string;
        type?: string;
        function: {
          name: string;
          arguments: string;
        };
      }> | null;
    };
  }>;
}

/** Hermes-style Workers AI response */
interface HermesAIResponse {
  response?: string;
  tool_calls?: Array<{
    id?: string;
    name?: string;
    arguments?: string | Record<string, unknown>;
    function?: {
      name: string;
      arguments: string | Record<string, unknown>;
    };
  }>;
}

/** Workers AI chat message format */
interface AIChatMessage {
  role: "user" | "assistant" | "tool" | "system";
  content: string | null;
  tool_call_id?: string;
  tool_calls?: Array<{
    id: string;
    type: "function";
    function: {
      name: string;
      arguments: string;
    };
  }>;
}

const DEFAULT_MODEL = "@hf/nousresearch/hermes-2-pro-mistral-7b";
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

    // Set the authenticated user from the worker (called before WebSocket upgrade)
    if (request.method === "POST" && url.pathname.endsWith("/set-user")) {
      try {
        const body = (await request.json()) as { userId?: string };
        if (body.userId) {
          this.authenticatedUser = { id: body.userId } as AuthUser;
          await this.ctx.storage.put("authenticatedUserId", body.userId);
        }
        return Response.json({ ok: true });
      } catch {
        return Response.json({ error: "Invalid body" }, { status: 400 });
      }
    }

    // HTTP-based chat endpoint for synchronous request/response (e.g. Telegram)
    if (request.method === "POST" && url.pathname.endsWith("/chat")) {
      return this.handleHttpChat(request);
    }

    // Retrieve conversation history
    if (request.method === "GET" && url.pathname.endsWith("/history")) {
      return this.handleGetHistory();
    }

    // Dynamic config storage (used by __dynamic_config__ DO instance)
    if (url.pathname.endsWith("/dynamic-config")) {
      if (request.method === "GET") {
        return this.handleGetDynamicConfig();
      }
      if (request.method === "PUT") {
        return this.handleSetDynamicConfig(request);
      }
    }

    const upgradeHeader = request.headers.get("Upgrade");
    if (upgradeHeader?.toLowerCase() === "websocket") {
      await this.ensureInitialized();

      // Check for user ID from header (set by worker auth middleware)
      const headerUserId = request.headers.get("X-User-Id");
      if (headerUserId) {
        this.authenticatedUser = { id: headerUserId } as AuthUser;
      } else if (this.config.auth) {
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

    return new Response("Expected WebSocket, POST /configure, POST /chat, or GET /history", {
      status: 400,
    });
  }

  private async handleConfigure(request: Request): Promise<Response> {
    try {
      const body = (await request.json()) as {
        tools?: AIToolDefinition[];
        config?: OrchestratorConfig;
        enabledTools?: string[] | null;
      };

      if (body.tools) {
        this.toolDefinitions = body.tools;
        await this.ctx.storage.put("toolDefinitions", body.tools);
      }

      // Store enabledTools filter (used by callWorkersAI to restrict tool access)
      if (body.enabledTools !== undefined) {
        if (body.enabledTools === null) {
          await this.ctx.storage.delete("enabledTools");
        } else {
          await this.ctx.storage.put("enabledTools", body.enabledTools);
        }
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

  // ── Dynamic Config (shared config DO instance) ────────────────────

  private async handleGetDynamicConfig(): Promise<Response> {
    const config = await this.ctx.storage.get<Record<string, unknown>>("dynamicConfig");
    return Response.json({ dynamicConfig: config ?? {} });
  }

  private async handleSetDynamicConfig(request: Request): Promise<Response> {
    try {
      const body = await request.json() as Record<string, unknown>;
      const existing = (await this.ctx.storage.get<Record<string, unknown>>("dynamicConfig")) ?? {};
      const merged = { ...existing, ...body };
      await this.ctx.storage.put("dynamicConfig", merged);
      return Response.json({ ok: true, dynamicConfig: merged });
    } catch {
      return Response.json({ error: "Invalid payload" }, { status: 400 });
    }
  }

  /**
   * Return the full conversation history for this DO instance.
   */
  private async handleGetHistory(): Promise<Response> {
    await this.ensureInitialized();
    return Response.json({ messages: this.conversationHistory });
  }

  /**
   * Handle a synchronous HTTP chat request.
   * Accepts { content: string, userId?: string } and returns { content: string }
   * with the AI response after processing any tool calls.
   */
  private async handleHttpChat(request: Request): Promise<Response> {
    await this.ensureInitialized();

    // Check for user ID from header (set by worker auth middleware) or body
    const headerUserId = request.headers.get("X-User-Id");
    if (headerUserId) {
      this.authenticatedUser = { id: headerUserId } as AuthUser;
    }

    // Authenticate user from request headers if auth is configured
    if (this.config.auth && !this.authenticatedUser) {
      const session = await (this.config.auth as BetterAuthAPI).getSession({
        headers: request.headers,
      });
      if (session?.user) {
        this.authenticatedUser = session.user;
      }
    }

    try {
      const body = (await request.json()) as { content?: string; userId?: string };
      const content = body?.content;

      // Accept userId from body (e.g. Telegram webhook handler)
      if (body?.userId) {
        this.authenticatedUser = { id: body.userId } as AuthUser;
        console.log(`[DO handleHttpChat] Set user from body: ${body.userId}`);
      }

      console.log(`[DO handleHttpChat] authenticatedUser:`, this.authenticatedUser?.id ?? "NONE");

      if (!content || typeof content !== "string") {
        return Response.json(
          { error: "Missing or invalid 'content' field" },
          { status: 400 },
        );
      }

      const responseContent = await this.runConversationLoop(content);

      await this.ctx.storage.put("conversationHistory", this.conversationHistory);
      return Response.json({ content: responseContent });
    } catch (err) {
      await this.ctx.storage.put("conversationHistory", this.conversationHistory);
      const errorMessage = err instanceof Error ? err.message : "An unexpected error occurred";
      console.error("Orchestrator HTTP chat error:", err);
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

    // Restore authenticated user from storage (survives DO hibernation)
    if (!this.authenticatedUser) {
      const storedUserId = await this.ctx.storage.get<string>("authenticatedUserId");
      if (storedUserId) {
        this.authenticatedUser = { id: storedUserId } as AuthUser;
      }
    }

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
    try {
      const responseContent = await this.runConversationLoop(content);

      await this.ctx.storage.put("conversationHistory", this.conversationHistory);
      ws.send(JSON.stringify({ type: "response", content: responseContent }));
    } catch (err) {
      await this.ctx.storage.put("conversationHistory", this.conversationHistory);
      const errorMessage = err instanceof Error ? err.message : "An unexpected error occurred";
      console.error("Orchestrator error:", errorMessage);
      ws.send(JSON.stringify({ type: "error", error: `I encountered an error processing your request: ${errorMessage}` }));
    }
  }

  /**
   * Main conversation loop that handles multi-turn tool calling.
   * Supports both OpenAI-compatible models (kimi) and Hermes-style models.
   */
  private async runConversationLoop(userContent: string): Promise<string> {
    const model = this.config.model ?? DEFAULT_MODEL;
    const maxRounds = this.config.maxToolRounds ?? DEFAULT_MAX_TOOL_ROUNDS;

    this.conversationHistory.push({
      role: "user",
      content: userContent,
      timestamp: new Date().toISOString(),
    });

    let rounds = 0;

    while (rounds < maxRounds) {
      rounds++;

      const systemMessage: AIChatMessage = {
        role: "system",
        content: this.config.systemPrompt ?? DEFAULT_SYSTEM_PROMPT,
      };
      const aiMessages: AIChatMessage[] = [
        systemMessage,
        ...this.buildAIMessages(),
      ];

      const aiResponse = await this.callWorkersAI(model, aiMessages);

      if (aiResponse.toolCalls && aiResponse.toolCalls.length > 0) {
        console.log(`[Orchestrator] AI requested tool calls:`, JSON.stringify(aiResponse.toolCalls));
        // Record the assistant message with tool calls
        this.conversationHistory.push({
          role: "assistant",
          content: aiResponse.content || "",
          toolCalls: aiResponse.toolCalls,
          timestamp: new Date().toISOString(),
        });

        // Execute tools
        const toolResults = await this.executeToolCalls(aiResponse.toolCalls);

        // Record tool results
        this.conversationHistory.push({
          role: "tool",
          content: "",
          toolResults,
          timestamp: new Date().toISOString(),
        });

        continue;
      }

      // Final text response — no tool calls
      this.conversationHistory.push({
        role: "assistant",
        content: aiResponse.content,
        timestamp: new Date().toISOString(),
      });

      return aiResponse.content;
    }

    // Reached max rounds
    const fallbackMsg = "I've reached the maximum number of tool calls for this request.";
    this.conversationHistory.push({ role: "assistant", content: fallbackMsg, timestamp: new Date().toISOString() });
    return fallbackMsg;
  }

  /**
   * Call Workers AI and normalize the response regardless of model format.
   * Handles:
   * - OpenAI chat completion format (kimi, etc): { choices: [{ message: { content, tool_calls } }] }
   * - Hermes-style format: { response, tool_calls: [{ name, arguments }] }
   * - Plain string response
   */
  private async callWorkersAI(
    model: string,
    messages: AIChatMessage[],
  ): Promise<{ content: string; toolCalls?: ToolCall[] }> {
    const aiParams: Record<string, unknown> = { messages };

    // Filter tools by dynamic enabledTools allowlist if set
    let activeTools = this.toolDefinitions;
    const enabledTools = await this.ctx.storage.get<string[]>("enabledTools");
    if (enabledTools && enabledTools.length > 0) {
      activeTools = activeTools.filter((td) => enabledTools.includes(td.function.name));
    }

    if (activeTools.length > 0) {
      // Use OpenAI-style tool format for models like kimi that expect it
      aiParams.tools = activeTools.map((td) => ({
        type: "function",
        function: {
          name: td.function.name,
          description: td.function.description,
          parameters: td.function.parameters,
        },
      }));
    }

    const rawResponse = await this.env.AI.run(
      model as any,
      aiParams as AiTextGenerationInput,
    );

    return this.normalizeAIResponse(rawResponse);
  }

  /**
   * Normalize various Workers AI response formats into a consistent shape.
   */
  private normalizeAIResponse(
    rawResponse: unknown,
  ): { content: string; toolCalls?: ToolCall[] } {
    // Plain string response
    if (typeof rawResponse === "string") {
      return { content: rawResponse };
    }

    const response = rawResponse as Record<string, unknown>;

    // OpenAI chat completion format: { choices: [{ message: { content, tool_calls } }] }
    if ("choices" in response && Array.isArray(response.choices)) {
      const completion = response as unknown as OpenAIChatCompletion;
      const message = completion.choices?.[0]?.message;

      if (!message) {
        return { content: "" };
      }

      const content = message.content ?? "";

      if (message.tool_calls && message.tool_calls.length > 0) {
        const toolCalls: ToolCall[] = message.tool_calls.map((tc, index) => ({
          id: tc.id ?? `call_${Date.now()}_${index}`,
          name: tc.function.name,
          arguments: parseToolArguments(tc.function.arguments),
        }));

        return { content, toolCalls };
      }

      return { content };
    }

    // Hermes-style format: { response, tool_calls: [{ name, arguments }] }
    if ("response" in response || "tool_calls" in response) {
      const hermes = response as unknown as HermesAIResponse;
      const content = hermes.response ?? "";

      if (hermes.tool_calls && hermes.tool_calls.length > 0) {
        const toolCalls: ToolCall[] = hermes.tool_calls
          .map((tc, index) => {
            const name = tc.function?.name ?? tc.name ?? "";
            const args = tc.function?.arguments ?? tc.arguments ?? {};
            if (!name) return null;
            return {
              id: tc.id ?? `call_${Date.now()}_${index}`,
              name,
              arguments: parseToolArguments(args),
            };
          })
          .filter((tc): tc is NonNullable<typeof tc> => tc !== null);

        return { content, toolCalls: toolCalls.length > 0 ? toolCalls : undefined };
      }

      return { content };
    }

    // Fallback: stringify the response
    return { content: JSON.stringify(rawResponse) };
  }

  /**
   * Build AI messages from conversation history.
   * For OpenAI-compatible models, tool calls and results use the standard format.
   */
  private buildAIMessages(): AIChatMessage[] {
    const aiMessages: AIChatMessage[] = [];

    for (const msg of this.conversationHistory) {
      if (msg.role === "tool" && msg.toolResults) {
        // Each tool result becomes a separate "tool" message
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
        // Assistant message with tool_calls in OpenAI format
        aiMessages.push({
          role: "assistant",
          content: msg.content || null,
          tool_calls: msg.toolCalls.map((tc) => ({
            id: tc.id,
            type: "function" as const,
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

  private async executeToolCalls(toolCalls: ToolCall[]): Promise<ToolResult[]> {
    const results: ToolResult[] = [];

    for (const toolCall of toolCalls) {
      try {
        if (this.mcpServices.length > 0) {
          // Direct execution when services are available (e.g. setServices was called)
          const serviceCtx = this.buildServiceContext();
          results.push(await executeToolCall(toolCall, this.mcpServices, serviceCtx));
          continue;
        }

        // Delegate tool execution back to the worker via internal endpoint
        console.log(`[DO executeToolCalls] Calling tool: ${toolCall.name}, args:`, JSON.stringify(toolCall.arguments), `userId: ${this.authenticatedUser?.id ?? "NONE"}`);
        const execResponse = await this.env.WORKER.fetch(
          new Request("https://internal/__tool_execute", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              toolCallId: toolCall.id,
              name: toolCall.name,
              arguments: toolCall.arguments,
              userId: this.authenticatedUser?.id,
            }),
          }),
        );

        if (!execResponse.ok) {
          const errBody = await execResponse.text();
          results.push({
            toolCallId: toolCall.id,
            result: null,
            error: `Tool execution failed: ${errBody}`,
          });
          continue;
        }

        const execResult = (await execResponse.json()) as { result?: unknown; error?: string };
        results.push({
          toolCallId: toolCall.id,
          result: execResult.result ?? null,
          error: execResult.error,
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
