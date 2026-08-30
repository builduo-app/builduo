import { OpenAPIHono, createRoute, z } from "@hono/zod-openapi";
import type { MiddlewareHandler } from "hono";
import type { ModuleRegistry } from "./registry.js";
import type { ServiceDefinition, ServiceContext, HttpMethod, ApiContentType } from "./types.js";
import { ServiceError } from "./types.js";
import { isValidPermission } from "./rbac.js";
import type { RbacMiddleware } from "./rbac.js";

/**
 * Builds Hono routes from registry API services with OpenAPI spec generation,
 * Zod input validation, and optional auth middleware.
 */
export class ApiRouter {
  private hiddenModules: Set<string>;

  constructor(
    private registry: ModuleRegistry,
    private authMiddleware?: MiddlewareHandler,
    private rbacMiddleware?: RbacMiddleware,
    options?: { hiddenModules?: string[] },
  ) {
    this.hiddenModules = new Set(options?.hiddenModules ?? []);
  }

  /**
   * Build an OpenAPIHono app with routes for all API-exposed services.
   * Each route validates input via Zod, enforces auth when configured,
   * and generates OpenAPI metadata automatically.
   *
   * Services from hidden modules are registered as functional routes
   * but excluded from the OpenAPI documentation.
   */
  buildRoutes(createContext: (c: any) => ServiceContext | Promise<ServiceContext>): OpenAPIHono {
    const app = new OpenAPIHono({
      defaultHook: (result, c) => {
        if (!result.success) {
          const details = result.error.issues.map((issue) => ({
            field: issue.path.join("."),
            message: issue.message,
            code: issue.code,
          }));
          return c.json(
            { error: "VALIDATION_ERROR", message: "Validation failed", details },
            400,
          );
        }
      },
    });

    const servicesWithModule = this.registry.getApiServicesWithModule();

    for (const { module, service } of servicesWithModule) {
      if (this.hiddenModules.has(module)) {
        this.registerHiddenService(app, service, createContext);
      } else {
        this.registerService(app, service, createContext);
      }
    }

    // Auto-register OpenAPI spec endpoint
    app.doc("/doc", {
      openapi: "3.1.0",
      info: { title: "API", version: "1.0.0" },
    });

    return app;
  }

  private registerService(
    app: OpenAPIHono,
    service: ServiceDefinition,
    createContext: (c: any) => ServiceContext | Promise<ServiceContext>,
  ): void {
    const api = service.exposure.api!;
    const method = api.method.toLowerCase() as Lowercase<HttpMethod>;
    const authRequired = api.auth !== false; // defaults to true
    const permission = api.permission;

    // Validate permission string at route construction time (fail-fast)
    if (permission && !isValidPermission(permission)) {
      throw new Error(
        `Invalid permission "${permission}" on service "${api.path}". Permission must match the format "module:action" (lowercase alphanumeric and hyphens only).`,
      );
    }

    // Build middleware array — auth first if required, then RBAC
    const middleware: MiddlewareHandler[] = [];
    if (authRequired && this.authMiddleware) {
      middleware.push(this.authMiddleware);
    }
    if (authRequired && permission && this.rbacMiddleware) {
      middleware.push(this.rbacMiddleware.forPermission(permission));
    }

    const isBodyMethod = ["post", "put", "patch"].includes(method);
    const isMultipart = api.contentType === "multipart";

    // Extract path parameter names from the route path (e.g. "{user_id}" → "user_id")
    const pathParamNames = (api.path.match(/\{(\w+)\}/g) || []).map((p) =>
      p.slice(1, -1),
    );

    // Build a params schema from inputSchema fields that match path parameter names
    const inputShape =
      service.inputSchema instanceof z.ZodObject
        ? (service.inputSchema as z.ZodObject<any>).shape
        : {};
    const paramsShape: Record<string, z.ZodTypeAny> = {};
    const queryShape: Record<string, z.ZodTypeAny> = {};
    for (const [key, schema] of Object.entries(inputShape)) {
      if (pathParamNames.includes(key)) {
        paramsShape[key] = schema as z.ZodTypeAny;
      } else {
        queryShape[key] = schema as z.ZodTypeAny;
      }
    }
    const hasPathParams = Object.keys(paramsShape).length > 0;
    const hasQueryParams = Object.keys(queryShape).length > 0;

    const route = createRoute({
      method,
      path: api.path,
      tags: api.tags,
      description: api.description,
      ...(middleware.length > 0 ? { middleware } : {}),
      request: isBodyMethod
        ? {
            body: isMultipart
              ? {
                  content: {
                    "multipart/form-data": {
                      schema: service.inputSchema,
                    },
                  },
                  required: true,
                }
              : {
                  content: {
                    "application/json": {
                      schema: service.inputSchema,
                    },
                  },
                  required: true,
                },
            ...(hasPathParams
              ? { params: z.object(paramsShape) }
              : {}),
          }
        : {
            ...(hasQueryParams
              ? { query: z.object(queryShape) }
              : {}),
            ...(hasPathParams
              ? { params: z.object(paramsShape) }
              : {}),
          },
      responses: {
        200: {
          content: {
            "application/json": {
              schema: service.outputSchema,
            },
          },
          description: api.description ?? "Successful response",
        },
        400: {
          content: {
            "application/json": {
              schema: z.object({
                error: z.literal("VALIDATION_ERROR"),
                message: z.string(),
                details: z.array(
                  z.object({
                    field: z.string(),
                    message: z.string(),
                    code: z.string(),
                  }),
                ),
              }),
            },
          },
          description: "Validation error",
        },
        ...(authRequired
          ? {
              401: {
                content: {
                  "application/json": {
                    schema: z.object({
                      error: z.literal("UNAUTHORIZED"),
                      message: z.string(),
                    }),
                  },
                },
                description: "Authentication required",
              },
            }
          : {}),
        ...(authRequired && permission
          ? {
              403: {
                content: {
                  "application/json": {
                    schema: z.object({
                      error: z.literal("FORBIDDEN"),
                      message: z.string(),
                    }),
                  },
                },
                description: "Insufficient permissions",
              },
            }
          : {}),
        500: {
          content: {
            "application/json": {
              schema: z.object({
                error: z.string(),
                message: z.string(),
              }),
            },
          },
          description: "Internal server error",
        },
      },
    });

    app.openapi(route, async (c) => {
      let input: Record<string, unknown>;
      if (isBodyMethod) {
        if (isMultipart) {
          // ponytail: Hono's parseBody with { all: true } handles repeated field names as arrays.
          // File fields arrive as native File objects; text fields as strings.
          const parsed = await c.req.parseBody({ all: true });
          const params = hasPathParams
            ? (c.req.valid("param" as never) as Record<string, unknown>)
            : {};
          input = { ...parsed, ...params };

          // Validate non-file fields via the service's inputSchema.
          // File instances pass through — they're validated by the zFile() helper schema.
          const validated = service.inputSchema.safeParse(input);
          if (!validated.success) {
            const details = validated.error.issues.map((issue: any) => ({
              field: issue.path.join("."),
              message: issue.message,
              code: issue.code,
            }));
            return c.json(
              { error: "VALIDATION_ERROR", message: "Validation failed", details },
              400,
            );
          }
          input = validated.data as Record<string, unknown>;
        } else {
          const body = c.req.valid("json" as never) as Record<string, unknown>;
          const params = hasPathParams
            ? (c.req.valid("param" as never) as Record<string, unknown>)
            : {};
          input = { ...body, ...params };
        }
      } else {
        const query = hasQueryParams
          ? (c.req.valid("query" as never) as Record<string, unknown>)
          : {};
        const params = hasPathParams
          ? (c.req.valid("param" as never) as Record<string, unknown>)
          : {};
        input = { ...query, ...params };
      }

      try {
        const ctx = await createContext(c);
        const raw = await service.handler(ctx, input);
        // Strip `ui` field from API responses — it's only for MCP App rendering
        if (raw && typeof raw === "object" && "ui" in raw) {
          const { ui: _, ...data } = raw as Record<string, unknown>;
          return c.json(data, 200);
        }
        return c.json(raw, 200);
      } catch (err) {
        if (err instanceof ServiceError) {
          return c.json(
            {
              error: err.code,
              message: err.message,
              ...(err.details ? { details: err.details } : {}),
            },
            err.statusCode as any,
          );
        }
        console.error("Unhandled service error:", err);
        return c.json(
          { error: "INTERNAL_ERROR", message: "An unexpected error occurred" },
          500,
        );
      }
    });
  }

  /**
   * Register a service as a plain Hono route (functional but hidden from OpenAPI docs).
   * Used for modules that should not appear in the public API documentation.
   */
  private registerHiddenService(
    app: OpenAPIHono,
    service: ServiceDefinition,
    createContext: (c: any) => ServiceContext | Promise<ServiceContext>,
  ): void {
    const api = service.exposure.api!;
    const method = api.method.toLowerCase() as Lowercase<HttpMethod>;
    const authRequired = api.auth !== false;
    const permission = api.permission;

    if (permission && !isValidPermission(permission)) {
      throw new Error(
        `Invalid permission "${permission}" on service "${api.path}". Permission must match the format "module:action" (lowercase alphanumeric and hyphens only).`,
      );
    }

    const middleware: MiddlewareHandler[] = [];
    if (authRequired && this.authMiddleware) {
      middleware.push(this.authMiddleware);
    }
    if (authRequired && permission && this.rbacMiddleware) {
      middleware.push(this.rbacMiddleware.forPermission(permission));
    }

    const isBodyMethod = ["post", "put", "patch"].includes(method);
    const isMultipart = api.contentType === "multipart";

    const handler = async (c: any) => {
      let input: Record<string, unknown>;
      if (isBodyMethod) {
        if (isMultipart) {
          const parsed = await c.req.parseBody({ all: true });
          input = { ...parsed, ...c.req.param() };
        } else {
          input = { ...(await c.req.json()), ...c.req.param() };
        }
      } else {
        input = { ...c.req.query(), ...c.req.param() };
      }

      // Validate input with Zod
      const parsed = service.inputSchema.safeParse(input);
      if (!parsed.success) {
        const details = parsed.error.issues.map((issue: any) => ({
          field: issue.path.join("."),
          message: issue.message,
          code: issue.code,
        }));
        return c.json(
          { error: "VALIDATION_ERROR", message: "Validation failed", details },
          400,
        );
      }

      try {
        const ctx = await createContext(c);
        const raw = await service.handler(ctx, parsed.data);
        if (raw && typeof raw === "object" && "ui" in raw) {
          const { ui: _, ...data } = raw as Record<string, unknown>;
          return c.json(data, 200);
        }
        return c.json(raw, 200);
      } catch (err) {
        if (err instanceof ServiceError) {
          return c.json(
            {
              error: err.code,
              message: err.message,
              ...(err.details ? { details: err.details } : {}),
            },
            err.statusCode as any,
          );
        }
        console.error("Unhandled service error:", err);
        return c.json(
          { error: "INTERNAL_ERROR", message: "An unexpected error occurred" },
          500,
        );
      }
    };

    // Convert path from OpenAPI format {param} to Hono format :param
    const honoPath = api.path.replace(/\{(\w+)\}/g, ":$1");

    if (middleware.length > 0) {
      (app as any)[method](honoPath, ...middleware, handler);
    } else {
      (app as any)[method](honoPath, handler);
    }
  }
}
