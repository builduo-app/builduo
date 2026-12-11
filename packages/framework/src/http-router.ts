/**
 * HTTP routes under /api and their OpenAPI document (D39).
 *
 * Routes come from `tool({ route })` and `route()` (the `http` facet of a service). Each one is
 * served at `/api<path>`, validates its input with the service's Zod schema, and reaches the
 * handler only with a caller the gateway signed (public routes excepted): the app holds no token
 * verification. The same definitions build `/openapi.json`, the one description of the app's API
 * that frontends, code generators, Builduo and the open-source gateway all read.
 */
import { OpenAPIHono, createRoute, z } from "@hono/zod-openapi";
import type { Context, MiddlewareHandler } from "hono";
import { authenticate, userFromContext } from "./auth.js";
import type { ServiceContext, ServiceDefinition } from "./types.js";
import { ServiceError } from "./types.js";

/** Where routes are served. `/api/external` is Builduo's admin channel. */
export const API_PREFIX = "/api";

/** Every /api error has this shape (gateway and app alike). */
export function apiError(code: string, message: string, details?: unknown) {
  return { error: code, message, ...(details !== undefined ? { details } : {}) };
}

const ErrorSchema = z
  .object({ error: z.string(), message: z.string(), details: z.unknown().optional() })
  .openapi("Error");

/** The error statuses an operation can answer, with what they mean (shared by every operation). */
const ERRORS: Record<number, string> = {
  400: "VALIDATION_ERROR: the input doesn't match the schema (details lists each field)",
  401: "UNAUTHORIZED: no valid access token",
  402: "USAGE_LIMIT_REACHED or PROJECT_PAUSED: the app's owner has to upgrade, raise the cap or resume it",
  403: "FORBIDDEN (no access to this app) or INSUFFICIENT_SCOPE (a scope this operation needs is missing)",
  404: "NOT_FOUND",
  429: "RATE_LIMITED: retry after the Retry-After seconds",
  500: "INTERNAL_ERROR",
};

/** `list_invoices` / `get-invoice` → `listInvoices` / `getInvoice`. */
export function operationIdFor(name: string): string {
  return name.replace(/[-_]+([a-zA-Z0-9])/g, (_, ch: string) => ch.toUpperCase()).replace(/^[A-Z]/, (ch) => ch.toLowerCase());
}

/**
 * Query and path values arrive as strings; read `true`, `5` or `["a"]` as JSON when that parses,
 * so a `z.boolean()` or `z.number()` field works on GET. Anything else stays a string.
 */
function fromQueryString(value: unknown): unknown {
  if (typeof value !== "string") return value;
  try {
    const parsed = JSON.parse(value);
    return typeof parsed === "string" ? value : parsed;
  } catch {
    return value;
  }
}

function asQuery(shape: Record<string, z.ZodTypeAny>) {
  const out: Record<string, z.ZodTypeAny> = {};
  for (const [key, schema] of Object.entries(shape)) {
    out[key] = z.preprocess(fromQueryString, schema) as unknown as z.ZodTypeAny;
  }
  return z.object(out);
}

const issuesOf = (error: z.ZodError) =>
  error.issues.map((issue) => ({ field: issue.path.join("."), message: issue.message, code: issue.code }));

export interface DocumentEnv {
  /** The app's public URL (`servers`); Builduo sets JWKS_AUDIENCE to it. */
  appUrl?: string;
  /** The OAuth server (`<issuer>/oauth/authorize`, `/oauth/token`); Builduo sets JWKS_ISSUER. */
  issuer?: string;
}

export class HttpRouter {
  constructor(private services: ServiceDefinition[]) {
    const names = new Map<string, string>();
    const routes = new Map<string, string>();
    for (const s of services) {
      const http = s.exposure.http!;
      const id = operationIdFor(http.name);
      const key = `${http.method} ${http.path.replace(/\{\w+\}/g, "{}")}`;
      if (names.has(id)) throw new Error(`Two routes have the operation id "${id}" ("${names.get(id)}" and "${http.name}"); rename one`);
      if (routes.has(key)) throw new Error(`"${routes.get(key)}" and "${http.name}" both serve ${http.method} ${API_PREFIX}${http.path}`);
      names.set(id, http.name);
      routes.set(key, http.name);
    }
  }

  /** The routes, at their full `/api/...` paths. Mount with `app.route("/", ...)`. */
  build(createContext: (c: Context) => ServiceContext | Promise<ServiceContext>): OpenAPIHono {
    const app = new OpenAPIHono({
      defaultHook: (result, c) => {
        if (!result.success) return c.json(apiError("VALIDATION_ERROR", "Validation failed", issuesOf(result.error)), 400);
      },
    });
    for (const service of this.services) this.register(app, service, createContext);
    return app;
  }

  /** The OpenAPI 3.1 document. `servers` and the OAuth scheme only when the app knows them. */
  document(env: DocumentEnv = {}, title = "API", opts: { keepSecurity?: boolean } = {}): Record<string, any> {
    const doc = this.build(async () => {
      throw new Error("documents don't run handlers");
    }).getOpenAPI31Document({ openapi: "3.1.0", info: { title, version: "1.0.0" } }) as Record<string, any>;
    const issuer = env.issuer?.replace(/\/+$/, "");
    if (env.appUrl) doc.servers = [{ url: env.appUrl.replace(/\/+$/, "") }];
    doc.components = {
      ...doc.components,
      securitySchemes: {
        ...(issuer
          ? {
              oauth2: {
                type: "oauth2",
                description:
                  "Sign in through Builduo (authorization code with PKCE, S256). Send `resource` set to this app's URL on the authorize and token requests.",
                flows: {
                  authorizationCode: {
                    authorizationUrl: `${issuer}/oauth/authorize`,
                    tokenUrl: `${issuer}/oauth/token`,
                    refreshUrl: `${issuer}/oauth/token`,
                    scopes: this.scopes(),
                  },
                },
              },
            }
          : {}),
        bearer: { type: "http", scheme: "bearer", bearerFormat: "JWT", description: "A Builduo API token, for calls from your own server" },
      },
    };
    if (!issuer && !opts.keepSecurity) {
      for (const methods of Object.values<any>(doc.paths ?? {})) {
        for (const op of Object.values<any>(methods)) {
          if (Array.isArray(op.security) && op.security.length) op.security = op.security.filter((r: object) => !("oauth2" in r));
        }
      }
    }
    return doc;
  }

  /** Every scope an operation can need (with the base scope a Builduo token always carries). */
  private scopes(): Record<string, string> {
    const out: Record<string, string> = { "mcp:tools": "Use this app" };
    for (const s of this.services) for (const scope of scopesOf(s)) out[scope] = `Needed by some operations`;
    return out;
  }

  private register(app: OpenAPIHono, service: ServiceDefinition, createContext: (c: Context) => ServiceContext | Promise<ServiceContext>) {
    const http = service.exposure.http!;
    const method = http.method.toLowerCase() as "get" | "post" | "put" | "patch" | "delete";
    const hasBody = method === "post" || method === "put" || method === "patch";
    const multipart = http.contentType === "multipart";
    const shape = service.inputSchema instanceof z.ZodObject ? ((service.inputSchema as z.ZodObject<any>).shape as Record<string, z.ZodTypeAny>) : {};
    const pathNames = (http.path.match(/\{(\w+)\}/g) ?? []).map((p) => p.slice(1, -1));
    const params: Record<string, z.ZodTypeAny> = {};
    const rest: Record<string, z.ZodTypeAny> = {};
    for (const [key, schema] of Object.entries(shape)) (pathNames.includes(key) ? params : rest)[key] = schema;
    const hasParams = pathNames.length > 0;
    const hasRest = Object.keys(rest).length > 0;

    const required = scopesOf(service);
    const middleware: MiddlewareHandler[] = http.public
      ? []
      : [
          async (c, next) => {
            const why = await authenticate(c);
            if (why) return c.json(apiError("UNAUTHORIZED", why), 401);
            // The gateway checks the route's scopes first; this is the second line, and the only one
            // while the gateway's route table doesn't know the route yet (just after a deploy) or a
            // self-hosted gateway's document carries no scopes
            const held = userFromContext(c)?.scopes ?? [];
            const missing = required.filter((s) => !held.includes(s));
            if (missing.length) {
              return c.json(
                apiError("INSUFFICIENT_SCOPE", `${http.method} ${API_PREFIX}${http.path} needs ${missing.join(", ")}, which you haven't been granted for this app`),
                403,
              );
            }
            await next();
          },
        ];

    const errors = Object.fromEntries(
      Object.entries(ERRORS)
        // A public route is never refused for sign-in or access
        .filter(([status]) => !http.public || (status !== "401" && status !== "403"))
        .map(([status, description]) => [status, { description, content: { "application/json": { schema: ErrorSchema } } }]),
    );

    const route = createRoute({
      method,
      path: `${API_PREFIX}${http.path}`,
      operationId: operationIdFor(http.name),
      summary: http.description.split(/(?<=\.)\s/)[0],
      description: http.description,
      security: http.public ? [] : [{ oauth2: scopesOf(service) }, { bearer: [] }],
      ...(service.exposure.mcp ? { "x-builduo-tool": service.exposure.mcp.name } : {}),
      middleware,
      request: {
        ...(hasParams ? { params: asQuery(params) } : {}),
        ...(hasBody
          ? multipart
            ? { body: { required: true, content: { "multipart/form-data": { schema: z.object(rest) } } } }
            : hasRest
              ? { body: { required: true, content: { "application/json": { schema: z.object(rest) } } } }
              : {}
          : hasRest
            ? { query: asQuery(rest) }
            : {}),
      },
      responses: {
        200: { description: "Success", content: { "application/json": { schema: service.outputSchema } } },
        ...errors,
      },
    } as any);

    app.openapi(route, async (c: any) => {
      let input: Record<string, unknown> = { ...(hasParams ? c.req.valid("param") : {}) };
      if (hasBody && multipart) {
        input = { ...(await c.req.parseBody({ all: true })), ...input };
      } else if (hasBody && hasRest) {
        input = { ...c.req.valid("json"), ...input };
      } else if (!hasBody && hasRest) {
        input = { ...c.req.valid("query"), ...input };
      }
      // The whole input once more: refinements on the object and multipart fields
      const parsed = service.inputSchema.safeParse(input);
      if (!parsed.success) return c.json(apiError("VALIDATION_ERROR", "Validation failed", issuesOf(parsed.error)), 400);

      try {
        const raw = await service.handler(await createContext(c), parsed.data);
        // `ui` is for MCP Apps rendering only
        if (raw && typeof raw === "object" && !Array.isArray(raw) && "ui" in raw) {
          const { ui: _, ...data } = raw as Record<string, unknown>;
          return c.json(data, 200);
        }
        return c.json(raw ?? null, 200);
      } catch (err) {
        if (err instanceof ServiceError) return c.json(apiError(err.code, err.message, err.details), err.statusCode as any);
        console.error("Unhandled service error:", err);
        return c.json(apiError("INTERNAL_ERROR", "An unexpected error occurred"), 500);
      }
    });
  }
}

/**
 * The app's OpenAPI document from its config alone, without building or running the app: what
 * `/openapi.json` serves, minus what comes from the deploy's env (`servers`, the OAuth URLs).
 * Builduo's check prints it from the project's src/app.config.ts to compare the API with the live
 * one before a deploy (D39 slice 4). Throws the framework's message on an invalid route.
 */
export function openApiDocument(config: { name?: string; modules: { services: ServiceDefinition[] }[] }): Record<string, any> {
  const services = config.modules.flatMap((m) => m.services).filter((s) => s.exposure.http != null);
  // Each operation keeps its security requirements (they come from the code); only the schemes
  // that need the deploy's env are left out
  return new HttpRouter(services).document({}, config.name ?? "API", { keepSecurity: true });
}

/** The scopes a route needs: its tool's, else its own. */
export function scopesOf(service: ServiceDefinition): string[] {
  return service.exposure.mcp?.scopes ?? service.exposure.http?.scopes ?? [];
}
