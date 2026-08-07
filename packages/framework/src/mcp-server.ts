import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPTransport } from "@hono/mcp";
import type { Context } from "hono";
import type { ModuleRegistry } from "./registry.js";
import type { ServiceContext, ServiceDefinition } from "./types.js";
import { generateMcpAppHtml } from "./mcp-app-html.js";

/**
 * Adapts the ModuleRegistry's MCP-exposed services into an MCP server
 * using @modelcontextprotocol/sdk and @hono/mcp StreamableHTTPTransport.
 *
 * Creates a fresh McpServer per request to avoid "already connected" errors
 * in the stateless Cloudflare Workers model.
 */
export class McpServerAdapter {
  private services: ServiceDefinition[] = [];
  // ponytail: per-request Hono context stashed here so tool handlers can
  // access it. Ceiling: not safe for concurrent requests on the same
  // adapter instance — fine for CF Workers (one request per isolate tick).
  private _currentContext: Context | null = null;

  constructor(
    private registry: ModuleRegistry,
    private createContext: (c: Context) => ServiceContext,
  ) {}

  /** Store the services list for per-request server creation */
  registerTools(services?: ServiceDefinition[]): void {
    this.services = services ?? this.registry.getMcpServices();
  }

  /**
   * Create a fresh McpServer with all tools and resources registered.
   * Called per-request to avoid transport reuse issues.
   */
  private buildServer(): McpServer {
    const server = new McpServer({
      name: "buildee-mcp",
      version: "1.0.0",
    });

    for (const service of this.services) {
      const mcp = service.exposure.mcp!;
      const isApp = mcp.ui?.enabled === true;
      const uiMode = mcp.ui?.mode ?? "result";
      const customHtml = mcp.ui?.customHtml;
      const resourceUri = isApp ? `ui://${mcp.name}/app.html` : undefined;

      server.registerTool(
        mcp.name,
        {
          description: mcp.description,
          inputSchema: service.inputSchema,
          ...(resourceUri ? { _meta: { ui: { resourceUri, mode: uiMode, ...(customHtml ? { customHtml } : {}) } } } : {}),
        },
        async (args, extra) => {
          const parseResult = await service.inputSchema.safeParseAsync(args);

          if (!parseResult.success) {
            const details = parseResult.error.issues.map(
              (issue: { path: (string | number)[]; message: string; code: string }) => ({
                field: issue.path.join("."),
                message: issue.message,
                code: issue.code,
              }),
            );

            return {
              isError: true,
              content: [
                {
                  type: "text" as const,
                  text: JSON.stringify({
                    error: "VALIDATION_ERROR",
                    message: "Validation failed",
                    details,
                  }),
                },
              ],
            };
          }

          try {
            const ctx = this.createContext(
              this._currentContext ??
                (extra as unknown as { _honoContext?: Context })._honoContext ??
                ({} as Context),
            );
            const result = await service.handler(ctx, parseResult.data);

            return {
              content: [
                {
                  type: "text" as const,
                  text: JSON.stringify(result),
                },
              ],
            };
          } catch (err) {
            const message =
              err instanceof Error ? err.message : "An unexpected error occurred";
            return {
              isError: true,
              content: [
                {
                  type: "text" as const,
                  text: JSON.stringify({
                    error: "EXECUTION_ERROR",
                    message,
                  }),
                },
              ],
            };
          }
        },
      );

      if (isApp && resourceUri) {
        const html = generateMcpAppHtml(mcp.name);
        server.registerResource(
          `${mcp.name}-app`,
          resourceUri,
          { mimeType: "text/html", description: `Interactive UI for ${mcp.name}` },
          async () => ({
            contents: [{ uri: resourceUri, mimeType: "text/html", text: html }],
          }),
        );
      }
    }

    return server;
  }

  /**
   * Hono route handler for the /mcp endpoint.
   * Creates a fresh McpServer + transport per request (stateless, no sessions).
   */
  async handleRequest(c: Context): Promise<Response> {
    this._currentContext = c;
    try {
      const server = this.buildServer();
      const transport = new StreamableHTTPTransport({
        sessionIdGenerator: undefined, // Stateless — no Mcp-Session-Id required
        enableJsonResponse: true,
      });
      await server.connect(transport);

      const response = await transport.handleRequest(c);
      return response ?? new Response("No response from MCP transport", { status: 500 });
    } finally {
      this._currentContext = null;
    }
  }
}
