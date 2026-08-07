/**
 * OrchestratorAgent — AIChatAgent + Vercel AI SDK + Session memory.
 *
 * Replaces the old AIOrchestratorDO with:
 * - Streaming responses via `streamText`
 * - Standard cf_agent_chat_* WebSocket protocol (useAgentChat compatible)
 * - Session-based persistent memory (context blocks, compaction)
 * - Tool execution delegated to the worker via /__tool_execute
 *
 * Requires `cloudflare:workers` runtime — import from "@buildee/framework/cloudflare".
 */
import { AIChatAgent } from "@cloudflare/ai-chat";
import { Session } from "agents/experimental/memory/session";
import { createCompactFunction } from "agents/experimental/memory/utils";
import {
  streamText,
  convertToModelMessages,
  generateText,
  jsonSchema,
  stepCountIs,
  type ToolSet,
} from "ai";
import { createWorkersAI } from "workers-ai-provider";
import type { ServiceDefinition } from "./types.js";

// ── Types ───────────────────────────────────────────────────────────

export interface OrchestratorAgentConfig {
  model?: string;
  systemPrompt?: string;
  maxToolRounds?: number;
  enabledTools?: string[] | null;
}

interface ToolExecuteResponse {
  result?: unknown;
  error?: string;
}

// ── Constants ───────────────────────────────────────────────────────

const DEFAULT_MODEL = "@cf/nvidia/nemotron-3-120b-a12b";
const DEFAULT_SYSTEM_PROMPT =
  "You are a helpful AI assistant. You have access to tools that can help you accomplish tasks. Use them when appropriate to fulfill user requests.";
const DEFAULT_MAX_TOOL_ROUNDS = 10;

// ── Agent Class ─────────────────────────────────────────────────────

export class OrchestratorAgent extends AIChatAgent<CloudflareBindings> {
  // ponytail: Session wired lazily in onChatMessage since configureSession
  // pattern requires the DO to be fully initialized. Session handles
  // context blocks + compaction + FTS5 on top of AIChatAgent's message persistence.
  private _session: ReturnType<typeof Session.create> | null = null;

  private getSession() {
    if (!this._session) {
      this._session = Session.create(this)
        .withContext("soul", {
          provider: { get: () => this.getSoulPrompt() },
        })
        .withContext("memory", {
          description: "Important facts learned about the user during conversation.",
          maxTokens: 2000,
        })
        .withCachedPrompt()
        .onCompaction(createCompactFunction({
          summarize: (prompt) => this.summarizeForCompaction(prompt),
        }))
        .compactAfter(80_000);
      // ponytail: FTS5 search not added yet — uncomment when needed:
      // .withSearchableHistory("history")
      // This would add a search_context tool the model can use to search past messages.
      // Ceiling: adds ~500 bytes per message to the FTS index. Enable for long-lived agents.
    }
    return this._session;
  }

  async onChatMessage(
    _onFinish: unknown,
    options?: { body?: Record<string, unknown>; abortSignal?: AbortSignal },
  ) {
    const config = await this.getConfig();
    const workersai = createWorkersAI({ binding: this.env.AI });

    // ponytail: lazy self-configure if tools haven't been pushed yet.
    // Fetches tool definitions from the worker's /__agent_tools endpoint.
    // Ceiling: adds one internal fetch on first chat per DO instance.
    const existingTools = await this.getToolDefinitions();
    if (existingTools.length === 0) {
      try {
        const res = await this.env.WORKER.fetch(
          new Request("https://internal/__agent_tools"),
        );
        if (res.ok) {
          const data = (await res.json()) as {
            tools: Array<{ type: string; function: { name: string; description: string; parameters: Record<string, unknown> } }>;
            config?: { systemPrompt?: string; model?: string; maxToolRounds?: number };
          };
          if (data.tools?.length) {
            await this.setToolDefinitions(data.tools);
          }
          if (data.config) {
            await this.updateConfig(data.config);
          }
        }
      } catch {
        // Non-critical — model will just have no service tools
      }
    }

    // Build system prompt from Session context blocks
    const session = this.getSession();
    const systemPrompt = await session.freezeSystemPrompt();

    // Merge session tools (set_context, search_context) with service tools
    const sessionTools = await session.tools();
    const serviceTools = await this.buildServiceTools(config);

    const result = streamText({
      model: workersai(config.model ?? DEFAULT_MODEL),
      system: systemPrompt,
      messages: await convertToModelMessages(this.messages),
      tools: { ...sessionTools, ...serviceTools },
      stopWhen: stepCountIs(config.maxToolRounds ?? DEFAULT_MAX_TOOL_ROUNDS),
      abortSignal: options?.abortSignal,
    });

    return result.toUIMessageStreamResponse();
  }

  // ── Multi-Agent Extension Point ───────────────────────────────────
  //
  // ponytail: To add sub-agent delegation, use agentTool() from "agents/agent-tools":
  //
  //   import { agentTool } from "agents/agent-tools";
  //
  //   // In buildServiceTools or a separate method:
  //   tools.specialist = agentTool(SpecialistAgent, {
  //     description: "Delegate complex analysis to a specialist agent",
  //     inputSchema: z.object({ task: z.string() }),
  //   });
  //
  // Each sub-agent is a separate AIChatAgent subclass with its own DO binding.
  // wrangler.jsonc needs a new binding + migration for each sub-agent class.
  // The enabledTools config can restrict which sub-agents are active per-project.
  //
  // For retained child agents (long-lived sub-agents that remember context):
  //   const child = this.subAgent(SpecialistAgent, { name: `specialist-${userId}` });
  //   const result = await child.chat("Analyze this data...");
  //

  // ── Tool Building ─────────────────────────────────────────────────

  /**
   * Convert registered ServiceDefinitions to AI SDK tools.
   * Each tool executes by calling /__tool_execute on the WORKER binding.
   * Form-mode tools return immediately with a signal for the frontend to show the UI.
   */
  private async buildServiceTools(config: OrchestratorAgentConfig) {
    const toolDefs = await this.getToolDefinitions();
    const enabledTools = config.enabledTools;

    const tools: ToolSet = {};

    for (const def of toolDefs) {
      const name = def.function.name;

      // Apply enabledTools filter
      if (enabledTools && enabledTools.length > 0 && !enabledTools.includes(name)) {
        continue;
      }

      const isFormMode = (def as any)._meta?.ui?.mode === "form";

      // ponytail: jsonSchema() + execute has a TS overload quirk with non-Zod schemas.
      // Validation happens server-side in /__tool_execute anyway.
      (tools as any)[name] = {
        description: def.function.description,
        parameters: jsonSchema(def.function.parameters as any),
        execute: async (args: Record<string, unknown>) => {
          // Form-mode tools: don't execute server-side. Return a signal so the
          // frontend renders the MCP App iframe for user input collection.
          if (isFormMode) {
            return {
              __uiForm: true,
              toolName: name,
              message: "This action requires user input. A form will be displayed for the user to fill in.",
            };
          }

          const userId = this.getUserId();
          const res = await this.env.WORKER.fetch(
            new Request("https://internal/__tool_execute", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                toolCallId: `call_${Date.now()}`,
                name,
                arguments: args,
                userId,
              }),
            }),
          );

          const json = (await res.json()) as ToolExecuteResponse;
          if (json.error) throw new Error(json.error);
          return json.result;
        },
      };
    }

    return tools;
  }

  // ── Config Management ─────────────────────────────────────────────

  /**
   * Read dynamic config from DO SQLite storage.
   * Builduo pushes config here at runtime (system prompt, enabled tools, model).
   */
  async getConfig(): Promise<OrchestratorAgentConfig> {
    try {
      const rows = this.sql<{ key: string; value: string }>`
        SELECT key, value FROM orchestrator_config
      `;
      const config: OrchestratorAgentConfig = {};
      for (const row of rows) {
        if (row.key === "model") config.model = row.value;
        if (row.key === "systemPrompt") config.systemPrompt = row.value;
        if (row.key === "maxToolRounds") config.maxToolRounds = parseInt(row.value, 10);
        if (row.key === "enabledTools") config.enabledTools = JSON.parse(row.value);
      }
      return config;
    } catch {
      // Table doesn't exist yet — return defaults
      return {};
    }
  }

  /**
   * Update dynamic config. Called via @callable() or HTTP endpoint.
   */
  async updateConfig(update: Partial<OrchestratorAgentConfig>): Promise<void> {
    this.sql`
      CREATE TABLE IF NOT EXISTS orchestrator_config (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      )
    `;

    if (update.model !== undefined) {
      this.sql`INSERT OR REPLACE INTO orchestrator_config (key, value) VALUES ('model', ${update.model})`;
    }
    if (update.systemPrompt !== undefined) {
      this.sql`INSERT OR REPLACE INTO orchestrator_config (key, value) VALUES ('systemPrompt', ${update.systemPrompt})`;
    }
    if (update.maxToolRounds !== undefined) {
      this.sql`INSERT OR REPLACE INTO orchestrator_config (key, value) VALUES ('maxToolRounds', ${String(update.maxToolRounds)})`;
    }
    if (update.enabledTools !== undefined) {
      const val = update.enabledTools === null ? "null" : JSON.stringify(update.enabledTools);
      this.sql`INSERT OR REPLACE INTO orchestrator_config (key, value) VALUES ('enabledTools', ${val})`;
    }

    // Refresh the session prompt since system prompt may have changed
    const session = this.getSession();
    await session.refreshSystemPrompt();
  }

  // ── Tool Definitions Storage ──────────────────────────────────────

  /**
   * Store tool definitions pushed by the worker during routing.
   */
  async setToolDefinitions(tools: Array<{ type: string; function: { name: string; description: string; parameters: Record<string, unknown> }; _meta?: Record<string, unknown> }>): Promise<void> {
    this.sql`
      CREATE TABLE IF NOT EXISTS orchestrator_tools (
        name TEXT PRIMARY KEY,
        description TEXT NOT NULL,
        parameters TEXT NOT NULL,
        meta TEXT
      )
    `;
    // Migrate existing tables that lack the meta column
    try {
      this.sql`ALTER TABLE orchestrator_tools ADD COLUMN meta TEXT`;
    } catch {
      // Column already exists — ignore
    }
    this.sql`DELETE FROM orchestrator_tools`;
    for (const t of tools) {
      const meta = t._meta ? JSON.stringify(t._meta) : null;
      this.sql`INSERT INTO orchestrator_tools (name, description, parameters, meta) VALUES (${t.function.name}, ${t.function.description}, ${JSON.stringify(t.function.parameters)}, ${meta})`;
    }
  }

  private async getToolDefinitions(): Promise<Array<{ function: { name: string; description: string; parameters: Record<string, unknown> }; _meta?: Record<string, unknown> }>> {
    try {
      const rows = this.sql<{ name: string; description: string; parameters: string; meta: string | null }>`
        SELECT name, description, parameters, meta FROM orchestrator_tools
      `;
      return [...rows].map((row) => ({
        function: {
          name: row.name,
          description: row.description,
          parameters: JSON.parse(row.parameters),
        },
        ...(row.meta ? { _meta: JSON.parse(row.meta) } : {}),
      }));
    } catch {
      return [];
    }
  }

  // ── Session Helpers ───────────────────────────────────────────────

  private async getSoulPrompt(): Promise<string> {
    const config = await this.getConfig();
    return config.systemPrompt ?? DEFAULT_SYSTEM_PROMPT;
  }

  private getUserId(): string | undefined {
    // ponytail: userId stored in DO state during routing (set by worker before WebSocket upgrade)
    try {
      const rows = this.sql<{ value: string }>`
        SELECT value FROM orchestrator_config WHERE key = 'userId'
      `;
      const row = [...rows][0];
      return row?.value;
    } catch {
      return undefined;
    }
  }

  /**
   * Store the authenticated user ID for tool execution context.
   */
  async setUserId(userId: string): Promise<void> {
    this.sql`
      CREATE TABLE IF NOT EXISTS orchestrator_config (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      )
    `;
    this.sql`INSERT OR REPLACE INTO orchestrator_config (key, value) VALUES ('userId', ${userId})`;
  }

  /**
   * Get the text content of the last assistant message.
   * Used by Telegram/programmatic callers after saveMessages() completes.
   */
  getLastAssistantText(): string | null {
    for (let i = this.messages.length - 1; i >= 0; i--) {
      const msg = this.messages[i];
      if (msg.role === "assistant" && msg.parts) {
        const text = msg.parts
          .filter((p) => p.type === "text")
          .map((p) => (p as { type: "text"; text: string }).text)
          .join("");
        if (text) return text;
      }
    }
    return null;
  }

  /**
   * Return the full conversation history.
   * Used by external callers (Builduo) to retrieve chat messages via RPC.
   */
  getHistory() {
    return this.messages;
  }

  /**
   * Programmatic chat turn for non-WebSocket callers (Telegram, cron, webhooks).
   * Submits a user message, blocks until the model responds, returns the text.
   */
  async chat(userMessage: string): Promise<string> {
    // Append user message and trigger onChatMessage
    const userMsg = {
      id: crypto.randomUUID(),
      role: "user" as const,
      parts: [{ type: "text" as const, text: userMessage }],
      createdAt: new Date(),
    };

    await this.saveMessages([...this.messages, userMsg as any]);

    // Wait for the model turn to complete (streaming + tool calls)
    await this.waitUntilStable({ timeout: 60_000 });

    return this.getLastAssistantText() ?? "I processed your request but have no response to share.";
  }

  /**
   * LLM summarization call used by createCompactFunction.
   * ponytail: simple single prompt. Upgrade path: use a cheaper/faster model for compaction.
   */
  private async summarizeForCompaction(prompt: string): Promise<string> {
    const workersai = createWorkersAI({ binding: this.env.AI });
    const config = await this.getConfig();
    const { text } = await generateText({
      model: workersai(config.model ?? DEFAULT_MODEL),
      prompt,
    });
    return text;
  }
}
