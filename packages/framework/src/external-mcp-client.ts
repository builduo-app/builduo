/**
 * External MCP client for the framework.
 *
 * Fetches credentials for connected external MCP servers from Builduo's
 * internal API, then communicates with those servers using stateless MCP
 * (SEP-2575: per-request _meta, MCP-Protocol-Version header, no handshake).
 *
 * Used by McpServerAdapter to aggregate external tools alongside the app's own.
 */

const MCP_PROTOCOL_VERSION = "2025-06-18";
const NS_SEP = "__";
const CREDENTIALS_CACHE_TTL_MS = 5 * 60 * 1000; // 5 minutes
const TOOLS_CACHE_TTL_MS = 5 * 60 * 1000; // 5 minutes
const REQUEST_TIMEOUT_MS = 15_000;

// ── Types ───────────────────────────────────────────────────────────

export interface ExternalServerCredentials {
  name: string;
  url: string;
  authType: "oauth" | "none";
  accessToken: string | null;
}

export interface ExternalToolDef {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  _meta?: { ui?: { resourceUri?: string; mode?: string; customHtml?: string } };
}

interface ToolsCache {
  tools: ExternalToolDef[];
  expiresAt: number;
}

interface CredentialsCache {
  servers: ExternalServerCredentials[];
  expiresAt: number;
}

// ── Client ──────────────────────────────────────────────────────────

/**
 * Manages communication with external MCP servers for a deployed worker.
 *
 * Lifecycle:
 * 1. Fetches connected server credentials from Builduo's internal API (cached)
 * 2. Calls tools/list on each external server (cached per server)
 * 3. On tools/call for a namespaced tool, routes to the correct external server
 */
export class ExternalMcpClient {
  private credentialsCache: CredentialsCache | null = null;
  private toolsCache = new Map<string, ToolsCache>();

  constructor(
    private builduoBaseUrl: string,
    private projectId: string,
  ) {}

  // ── Namespace helpers ─────────────────────────────────────────────

  static isExternalTool(name: string): boolean {
    return name.indexOf(NS_SEP) > 0;
  }

  static parseToolName(namespacedName: string): { serverName: string; toolName: string } | null {
    const idx = namespacedName.indexOf(NS_SEP);
    if (idx <= 0) return null;
    return { serverName: namespacedName.slice(0, idx), toolName: namespacedName.slice(idx + NS_SEP.length) };
  }

  static namespaceTool(serverName: string, toolName: string): string {
    return `${serverName}${NS_SEP}${toolName}`;
  }

  // ── Credentials (from Builduo internal API) ───────────────────────

  /**
   * Fetch connected external server credentials from Builduo.
   * Uses the incoming Bearer token to authenticate with Builduo's internal API.
   */
  async getCredentials(bearerToken: string): Promise<ExternalServerCredentials[]> {
    if (this.credentialsCache && this.credentialsCache.expiresAt > Date.now()) {
      return this.credentialsCache.servers;
    }

    try {
      const res = await fetchWithTimeout(
        `${this.builduoBaseUrl}/api/internal/projects/${this.projectId}/mcp-credentials`,
        {
          headers: {
            Authorization: `Bearer ${bearerToken}`,
            Accept: "application/json",
          },
        },
      );

      if (!res.ok) {
        console.warn(`[ExternalMcpClient] Failed to fetch credentials: ${res.status}`);
        return [];
      }

      const data = (await res.json()) as { servers: ExternalServerCredentials[] };
      this.credentialsCache = {
        servers: data.servers ?? [],
        expiresAt: Date.now() + CREDENTIALS_CACHE_TTL_MS,
      };
      return this.credentialsCache.servers;
    } catch (err) {
      console.warn("[ExternalMcpClient] Credentials fetch error:", err);
      return [];
    }
  }

  // ── Tool Discovery ────────────────────────────────────────────────

  /**
   * Fetch tools from all connected external servers.
   * Returns tools with namespaced names (servername__toolname).
   */
  async fetchAllTools(bearerToken: string): Promise<ExternalToolDef[]> {
    const servers = await this.getCredentials(bearerToken);
    if (servers.length === 0) return [];

    const results = await Promise.allSettled(
      servers.map((server) => this.fetchServerTools(server)),
    );

    const tools: ExternalToolDef[] = [];
    for (const result of results) {
      if (result.status === "fulfilled") {
        tools.push(...result.value);
      }
    }
    return tools;
  }

  private async fetchServerTools(server: ExternalServerCredentials): Promise<ExternalToolDef[]> {
    // Check cache
    const cached = this.toolsCache.get(server.name);
    if (cached && cached.expiresAt > Date.now()) {
      return cached.tools.map((t) => ({
        ...t,
        name: ExternalMcpClient.namespaceTool(server.name, t.name),
        description: `[${server.name}] ${t.description}`,
      }));
    }

    try {
      const result = await this.rpc(server, "tools/list");
      const rawTools: ExternalToolDef[] = (result as any)?.tools ?? [];

      // Cache raw (un-namespaced) tools
      this.toolsCache.set(server.name, {
        tools: rawTools,
        expiresAt: Date.now() + TOOLS_CACHE_TTL_MS,
      });

      // Return namespaced
      return rawTools.map((t) => ({
        ...t,
        name: ExternalMcpClient.namespaceTool(server.name, t.name),
        description: `[${server.name}] ${t.description ?? ""}`,
      }));
    } catch (err) {
      console.warn(`[ExternalMcpClient] tools/list failed for ${server.name}:`, err);
      return [];
    }
  }

  // ── Tool Execution ────────────────────────────────────────────────

  /**
   * Execute a namespaced tool on the correct external server.
   */
  async executeTool(
    bearerToken: string,
    namespacedName: string,
    args: Record<string, unknown>,
  ): Promise<{ content: Array<{ type: string; text: string }> }> {
    const parsed = ExternalMcpClient.parseToolName(namespacedName);
    if (!parsed) throw new Error(`Not a namespaced tool: ${namespacedName}`);

    const servers = await this.getCredentials(bearerToken);
    const server = servers.find((s) => s.name === parsed.serverName);
    if (!server) throw new Error(`External server "${parsed.serverName}" not connected`);

    const result = await this.rpc(server, "tools/call", {
      name: parsed.toolName,
      arguments: args,
    });

    return (result as any) ?? { content: [{ type: "text", text: JSON.stringify(result) }] };
  }

  // ── Resource Fetching (for MCP App UI) ────────────────────────────

  /**
   * Fetch a ui:// resource from the correct external server.
   */
  async fetchResource(
    bearerToken: string,
    serverName: string,
    uri: string,
  ): Promise<string | null> {
    const servers = await this.getCredentials(bearerToken);
    const server = servers.find((s) => s.name === serverName);
    if (!server) return null;

    try {
      const result = await this.rpc(server, "resources/read", { uri });
      return (result as any)?.contents?.[0]?.text ?? null;
    } catch {
      return null;
    }
  }

  // ── Stateless MCP JSON-RPC ────────────────────────────────────────

  private async rpc(
    server: ExternalServerCredentials,
    method: string,
    params?: Record<string, unknown>,
  ): Promise<unknown> {
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": MCP_PROTOCOL_VERSION,
    };

    if (server.accessToken) {
      headers["Authorization"] = `Bearer ${server.accessToken}`;
    }

    const body = {
      jsonrpc: "2.0",
      id: crypto.randomUUID(),
      method,
      params: {
        ...params,
        _meta: {
          "io.modelcontextprotocol/protocolVersion": MCP_PROTOCOL_VERSION,
          "io.modelcontextprotocol/clientInfo": { name: "buildee-worker", version: "1.0.0" },
          "io.modelcontextprotocol/clientCapabilities": {},
        },
      },
    };

    const res = await fetchWithTimeout(server.url, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
    });

    if (!res.ok) {
      throw new Error(`External MCP ${server.name} returned ${res.status}`);
    }

    const contentType = res.headers.get("content-type") ?? "";
    if (contentType.includes("text/event-stream")) {
      return this.parseSSE(res);
    }

    const json = (await res.json()) as { result?: unknown; error?: { code: number; message: string } };
    if (json.error) {
      throw new Error(`MCP error (${json.error.code}): ${json.error.message}`);
    }
    return json.result;
  }

  private async parseSSE(res: Response): Promise<unknown> {
    const text = await res.text();
    let lastResult: unknown = null;
    for (const line of text.split("\n")) {
      if (!line.startsWith("data: ")) continue;
      const data = line.slice(6).trim();
      if (!data || data === "[DONE]") continue;
      try {
        const parsed = JSON.parse(data);
        if (parsed.result !== undefined) lastResult = parsed.result;
      } catch { /* skip malformed */ }
    }
    return lastResult;
  }

  /** Invalidate all caches (call when config changes) */
  invalidate(): void {
    this.credentialsCache = null;
    this.toolsCache.clear();
  }
}

// ── Helpers ─────────────────────────────────────────────────────────

async function fetchWithTimeout(url: string, init?: RequestInit): Promise<Response> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timeout);
  }
}
