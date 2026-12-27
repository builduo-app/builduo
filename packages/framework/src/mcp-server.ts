import { createMcpHandler, McpServer } from "@modelcontextprotocol/server";
import { ACCOUNT_NOT_LINKED } from "./integrations.js";
import type { McpHttpHandler, McpServerFactory } from "@modelcontextprotocol/server";
import type { Context } from "hono";
import type { ModuleRegistry } from "./registry.js";
import type { ServiceContext, ServiceDefinition } from "./types.js";
import { generateMcpAppHtml } from "./mcp-app-html.js";
import { userFromContext, type AuthUser } from "./auth.js";

export type { McpHttpHandler };

/**
 * Whether the caller may see and call a tool (D7). Behind the gateway the caller's scopes arrive
 * signed (`x-builduo-scopes`, already narrowed to what they hold now); a tool that declares scopes
 * needs all of them. The gateway enforces this first; this is the second line, and the only one
 * when a self-hosted gateway has no TOOL_SCOPES. Callers that didn't come through the gateway
 * (local development, tests) aren't checked here.
 */
export function callableBy(user: Pick<AuthUser, "authSource" | "scopes"> | undefined, service: ServiceDefinition): boolean {
  const required = service.exposure.mcp?.scopes ?? [];
  if (!required.length || user?.authSource !== "gateway") return true;
  const held = user.scopes ?? [];
  return required.every((s) => held.includes(s));
}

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
    private createContext: (c: Context) => ServiceContext | Promise<ServiceContext>,
  ) {}

  /** Store the services list for handler creation */
  registerTools(services?: ServiceDefinition[]): void {
    this.services = services ?? this.registry.getMcpServices();
  }

  /**
   * Build the McpServer factory function.
   * ponytail: The Hono context is captured in a closure at request time —
   * the factory runs per-request inside createMcpHandler.
   * Ceiling: one adapter per app, context captured via closure, no concurrent
   * request concern on CF Workers.
   */
  private buildFactory(c: Context): McpServerFactory {
    const services = this.services.filter((s) => callableBy(userFromContext(c), s));
    const createCtx = this.createContext;
    return () => {
      const server = new McpServer({ name: "builduo-mcp", version: "1.0.0" });

      for (const service of services) {
        const mcp = service.exposure.mcp!;
        const isApp = mcp.ui?.enabled === true;
        const uiMode = mcp.ui?.mode ?? "result";
        const customHtml = mcp.ui?.customHtml;
        const resourceUri = isApp ? `ui://${mcp.name}/app.html` : undefined;

        // Detect file-accepting tools from their route's contentType
        const acceptsFile = service.exposure.http?.contentType === "multipart";

        // Build _meta object: ui metadata + file flag
        const meta: Record<string, unknown> = {};
        if (resourceUri) {
          meta.ui = { resourceUri, mode: uiMode, ...(customHtml ? { customHtml } : {}) };
        }
        if (acceptsFile) {
          meta.file = true;
        }

        const structured = mcp.structuredOutput === true;

        server.registerTool(
          mcp.name,
          {
            ...(mcp.title ? { title: mcp.title } : {}),
            description: mcp.description,
            ...(mcp.annotations ? { annotations: mcp.annotations } : {}),
            inputSchema: service.inputSchema,
            ...(structured ? { outputSchema: service.outputSchema } : {}),
            ...(Object.keys(meta).length > 0 ? { _meta: meta } : {}),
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
              const serviceCtx = await createCtx(c);
              const result = await service.handler(serviceCtx, parseResult.data);

              return {
                content: [
                  {
                    type: "text" as const,
                    text: JSON.stringify(result),
                  },
                ],
                ...(structured ? { structuredContent: result as Record<string, unknown> } : {}),
              };
            } catch (err) {
              // Logged so the error shows in the app's logs (dashboard, get_logs, builduo logs)
              console.error(`[tool ${mcp.name}]`, err);
              const message =
                err instanceof Error ? err.message : "An unexpected error occurred";
              return {
                isError: true,
                content: [
                  {
                    type: "text" as const,
                    text: JSON.stringify({
                      // The caller must link their own account first (6.5); the message says where
                      error:
                        (err as { code?: unknown })?.code === ACCOUNT_NOT_LINKED ? "ACCOUNT_NOT_LINKED" : "EXECUTION_ERROR",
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
    // ponytail: fresh handler per request so the factory closure captures the
    // current Hono context (with db, env, user, etc.). Ceiling: handler
    // construction is cheap — the weight is in McpServer creation which
    // happens once per request regardless.
    // responseMode: 'json' ensures modern-path requests get a plain JSON response
    // instead of SSE, which simplifies the orchestrator client.
    const handler = createMcpHandler(this.buildFactory(c), { responseMode: 'json' });
    return handler.fetch(c.req.raw);
  }
}
