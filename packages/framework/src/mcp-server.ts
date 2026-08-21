import { createMcpHandler, McpServer } from "@modelcontextprotocol/server";
import type { McpHttpHandler, McpServerFactory } from "@modelcontextprotocol/server";
import type { Context } from "hono";
import type { ModuleRegistry } from "./registry.js";
import type { ServiceContext, ServiceDefinition } from "./types.js";
import type { AuthUser } from "./auth.js";
import { generateMcpAppHtml } from "./mcp-app-html.js";

export type { McpHttpHandler };

/**
 * Adapts the ModuleRegistry's MCP-exposed services into a stateless MCP
 * server using @modelcontextprotocol/server v2's createMcpHandler.
 *
 * createMcpHandler builds a fresh McpServer per request internally —
 * no sessions, no initialize handshake on 2026-07-28, and automatic
 * backward-compat with 2025-era clients via legacy:'stateless' mode.
 */
export class McpServerAdapter {
  private services: ServiceDefinition[] = [];

  constructor(
    private registry: ModuleRegistry,
    private createContext: (c: Context) => ServiceContext,
  ) {}

  /** Store the services list for handler creation */
  registerTools(services?: ServiceDefinition[]): void {
    this.services = services ?? this.registry.getMcpServices();
  }

  /**
   * Build the McpServer factory function.
   * ponytail: The user is captured in a closure via the Hono context at
   * request time — the factory runs per-request inside createMcpHandler.
   * Ceiling: one adapter per app, user passed through closure, no concurrent
   * request concern on CF Workers.
   */
  private buildFactory(user?: AuthUser): McpServerFactory {
    const services = this.services;
    return () => {
      const server = new McpServer({ name: "buildee-mcp", version: "1.0.0" });

      for (const service of services) {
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
            ...(resourceUri
              ? { _meta: { ui: { resourceUri, mode: uiMode, ...(customHtml ? { customHtml } : {}) } } }
              : {}),
          },
          async (args) => {
            const parseResult = await service.inputSchema.safeParseAsync(args);

            if (!parseResult.success) {
              const details = parseResult.error.issues.map(
                (issue: { path: PropertyKey[]; message: string; code: string }) => ({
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
              // ponytail: user captured via closure from the Hono request context.
              // Ceiling: no full Hono `c` available — service context is minimal
              // (user + env). For full context, use the API router path instead.
              const serviceCtx = { user } as ServiceContext;
              const result = await service.handler(serviceCtx, parseResult.data);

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
    };
  }

  /**
   * Hono route handler for the /mcp endpoint.
   * Creates a per-request handler via createMcpHandler — speaks both
   * 2025-era (initialize handshake) and 2026-07-28 (no handshake) clients.
   */
  async handleRequest(c: Context): Promise<Response> {
    const authUser = c.get("authUser") as AuthUser | undefined;
    // ponytail: fresh handler per request so the factory closure captures the
    // current user. Ceiling: handler construction is cheap (no transport alloc) —
    // the weight is in McpServer creation which happens once per request regardless.
    // responseMode: 'json' ensures modern-path requests get a plain JSON response
    // instead of SSE, which simplifies the orchestrator client.
    const handler = createMcpHandler(this.buildFactory(authUser), { responseMode: 'json' });
    return handler.fetch(c.req.raw);
  }
}
