import type { ModuleRegistry } from "./registry.js";
import type { ServiceContext, ServiceDefinition } from "./types.js";
import { ServiceError } from "./types.js";

/**
 * Options for configuring the TransportLayer.
 */
export interface TransportLayerOptions {
  /** The env binding name for the AI Orchestrator Durable Object. Defaults to "ORCHESTRATOR". */
  orchestratorBinding?: string;
  /** The env binding name for the generic WebSocket service DO. Defaults to "WS_SERVICES". */
  wsServicesBinding?: string;
}

/**
 * Routes requests to the appropriate transport handler based on
 * the service's `exposure.api.transport` configuration.
 *
 * - "http" (default): invokes the service handler directly and returns a JSON response.
 * - "websocket": proxies the request to a Durable Object that uses the Hibernatable WebSocket API.
 */
export class TransportLayer {
  private readonly orchestratorBinding: string;
  private readonly wsServicesBinding: string;

  constructor(
    private createContext: (
      env: CloudflareBindings,
      ctx: ExecutionContext,
    ) => ServiceContext,
    options?: TransportLayerOptions,
  ) {
    this.orchestratorBinding = options?.orchestratorBinding ?? "ORCHESTRATOR";
    this.wsServicesBinding = options?.wsServicesBinding ?? "WS_SERVICES";
  }

  /**
   * Route a request to the correct transport for the given service.
   *
   * @param request  - The incoming Request
   * @param env      - Cloudflare environment bindings
   * @param service  - The resolved ServiceDefinition
   * @param execCtx  - The ExecutionContext (needed for HTTP handler invocation)
   * @param input    - Pre-validated input (already parsed by the API Router)
   */
  async route(
    request: Request,
    env: CloudflareBindings,
    service: ServiceDefinition,
    execCtx: ExecutionContext,
    input?: unknown,
  ): Promise<Response> {
    const transport = service.exposure.api?.transport ?? "http";

    if (transport === "websocket") {
      // If the service has a websocket handler, route to the generic WS_SERVICES DO
      // Otherwise fall back to the orchestrator DO (legacy behavior)
      const binding = service.websocket
        ? this.wsServicesBinding
        : this.orchestratorBinding;
      return this.routeWebSocket(request, env, binding);
    }

    // Default: HTTP transport
    return this.routeHttp(env, service, execCtx, input);
  }

  /**
   * HTTP transport: invoke the service handler directly and return a JSON response.
   */
  private async routeHttp(
    env: CloudflareBindings,
    service: ServiceDefinition,
    execCtx: ExecutionContext,
    input: unknown,
  ): Promise<Response> {
    try {
      const ctx = this.createContext(env, execCtx);
      const result = await service.handler(ctx, input);
      return Response.json(result);
    } catch (err) {
      if (err instanceof ServiceError) {
        return Response.json(
          {
            error: err.code,
            message: err.message,
            ...(err.details ? { details: err.details } : {}),
          },
          { status: err.statusCode },
        );
      }
      return Response.json(
        { error: "INTERNAL_ERROR", message: "An unexpected error occurred" },
        { status: 500 },
      );
    }
  }

  /**
   * WebSocket transport: proxy the request to a Durable Object stub
   * that uses the Hibernatable WebSocket API.
   *
   * The Durable Object namespace is resolved from `env[durableObjectBinding]`.
   * A stable ID is derived from the request URL pathname so that the same
   * endpoint consistently routes to the same Durable Object instance.
   */
  private async routeWebSocket(
    request: Request,
    env: CloudflareBindings,
    bindingName: string,
  ): Promise<Response> {
    const namespace = (env as Record<string, unknown>)[
      bindingName
    ] as DurableObjectNamespace | undefined;

    if (!namespace) {
      return Response.json(
        {
          error: "CONFIGURATION_ERROR",
          message: `Durable Object binding "${bindingName}" not found in environment`,
        },
        { status: 500 },
      );
    }

    // Derive a stable Durable Object ID from the URL pathname
    const url = new URL(request.url);
    const id = namespace.idFromName(url.pathname);
    const stub = namespace.get(id);

    // Forward the full request to the Durable Object
    return stub.fetch(request);
  }
}
