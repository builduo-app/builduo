import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPTransport } from "@hono/mcp";
import type { Context } from "hono";
import type { ModuleRegistry } from "./registry.js";
import type { ServiceContext, ServiceDefinition } from "./types.js";

/**
 * Adapts the ModuleRegistry's MCP-exposed services into an MCP server
 * using @modelcontextprotocol/sdk and @hono/mcp StreamableHTTPTransport.
 */
export class McpServerAdapter {
  private server: McpServer;
  // ponytail: per-request Hono context stashed here so tool handlers can
  // access it. Ceiling: not safe for concurrent requests on the same
  // adapter instance — fine for CF Workers (one request per isolate tick).
  private _currentContext: Context | null = null;

  constructor(
    private registry: ModuleRegistry,
    private createContext: (c: Context) => ServiceContext,
  ) {
    this.server = new McpServer({
      name: "buildee-mcp",
      version: "1.0.0",
    });
  }

  /** Register all MCP-exposed services as tools on the McpServer */
  registerTools(services?: ServiceDefinition[]): void {
    const toRegister = services ?? this.registry.getMcpServices();

    for (const service of toRegister) {
      const mcp = service.exposure.mcp!;

      this.server.registerTool(
        mcp.name,
        {
          description: mcp.description,
          inputSchema: service.inputSchema,
        },
        async (args, extra) => {
          // Validate input against the service's Zod schema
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
    }
  }

  /**
   * Hono route handler for the /mcp endpoint.
   * Creates a StreamableHTTPTransport, connects it to the McpServer,
   * and delegates request handling to the transport.
   */
  async handleRequest(c: Context): Promise<Response> {
    this._currentContext = c;
    try {
      const transport = new StreamableHTTPTransport({ sessionIdGenerator: () => crypto.randomUUID() });
      await this.server.connect(transport);

      const response = await transport.handleRequest(c);
      return response ?? new Response("No response from MCP transport", { status: 500 });
    } finally {
      this._currentContext = null;
    }
  }
}
