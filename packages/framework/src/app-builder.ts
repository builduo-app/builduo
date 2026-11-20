import { sql } from "drizzle-orm";
import { z } from "zod";
import { Hono } from "hono";
import type { MiddlewareHandler, Context } from "hono";
import type { ModuleConfig } from "./types.js";
import type { ServiceContext } from "./types.js";
import type { AuthUser } from "./auth.js";
import type { DrizzleClient } from "./database.js";
import { ModuleRegistry } from "./registry.js";
import { ApiRouter } from "./api-router.js";
import { McpServerAdapter } from "./mcp-server.js";
import { Scheduler } from "./scheduler.js";
import { QueueWorker } from "./queue-worker.js";
import { AuthMiddleware } from "./auth.js";
import { createServiceContext } from "./context.js";
import { createDrizzleClient } from "./database.js";
import { JwksAuthMiddleware } from "./jwks-auth.js";
import { GatewayAuthError, gatewaySecrets, verifyGatewayRequest } from "./gateway-auth.js";

// ── Types ───────────────────────────────────────────────────────────

/** Feature flags — toggle entire subsystems on/off */
export interface AppFeatures {
  /** Mount the /mcp endpoint, reached through the Builduo gateway (signed identity headers) */
  mcp?: boolean;
  /** Mount /api/external/* routes (Builduo's admin channel, JWKS-authenticated) */
  externalApi?: boolean;
  /** Allowlist of MCP tool names exposed on /mcp. If undefined, all MCP-capable services are exposed. */
  mcpTools?: string[];
}

/** Configuration passed to the AppBuilder */
export interface AppBuilderConfig {
  /** Display name for the application */
  name?: string;

  /** Modules to register with the framework */
  modules: ModuleConfig[];

  /** Feature flags */
  features: AppFeatures;

  /** Hono renderer middleware (e.g. jsxRenderer), applied globally if provided. */
  renderer?: MiddlewareHandler;

  /** Additional middleware to apply before all routes (CORS, logging, ...). */
  globalMiddleware?: MiddlewareHandler[];
}

/** The result of building an app — includes the Hono app and worker lifecycle handlers */
export interface BuiltApp {
  /** The fully-wired Hono application */
  app: Hono<{ Bindings: CloudflareBindings }>;

  /** Cloudflare scheduled event handler */
  scheduled: (
    controller: ScheduledController,
    env: CloudflareBindings,
    ctx: ExecutionContext,
  ) => Promise<void>;

  /** Cloudflare queue event handler */
  queue: (
    batch: MessageBatch,
    env: CloudflareBindings,
    ctx: ExecutionContext,
  ) => Promise<void>;

  /** The module registry (exposed for advanced use cases) */
  registry: ModuleRegistry;
}

// ── AppBuilder ──────────────────────────────────────────────────────

/**
 * Builds a fully-wired Hono application from declarative configuration: the MCP endpoint behind
 * the Builduo gateway, the API routes, Builduo's admin channel, queue dispatch and env checks.
 *
 * Apps have no user accounts or OAuth of their own (D1, D19). People reach tools from
 * Claude/ChatGPT through the gateway, which signs who they are; the app only verifies that
 * signature. A database is only needed when the tools store data.
 */
export class AppBuilder {
  build(config: AppBuilderConfig): BuiltApp {
    const { modules, features, renderer, globalMiddleware } = config;

    // ── Module Registry ───────────────────────────────────────────

    const registry = new ModuleRegistry();
    for (const mod of modules) {
      registry.register(mod);
    }

    // Single filter point for the mcpTools allowlist.
    const getActiveMcpServices = () => {
      const all = registry.getMcpServices();
      if (!features.mcpTools) return all;
      return all.filter((s) => features.mcpTools!.includes(s.exposure.mcp!.name));
    };

    // Builduo JWTs (and Builduo API tokens) on API routes
    const authMiddleware = new AuthMiddleware();

    // ── Context Factories ─────────────────────────────────────────

    function contextFromEnv(env: CloudflareBindings, ctx: ExecutionContext): ServiceContext {
      return createServiceContext(env, ctx);
    }

    async function contextFromHono(c: Context): Promise<ServiceContext> {
      const env = c.env as CloudflareBindings;
      const execCtx = c.executionCtx as ExecutionContext;
      const user = AuthMiddleware.getUserFromContext(c);
      const tenant = (c as any).get("tenant") as { id: string } | undefined;
      const db = ((c as any).get("db") as DrizzleClient | null) ?? null;

      // Per-user OpenConnector token, keyed by the verified user id only.
      let ocToken: string | undefined;
      if (user?.id && db) {
        try {
          const result = (await db.execute(
            sql`SELECT token FROM oc_tokens WHERE user_id = ${user.id}`,
          )) as unknown as Array<{ token: string }>;
          ocToken = result[0]?.token;
        } catch {
          // No oc_tokens table → no oomol client.
          ocToken = undefined;
        }
      }

      return createServiceContext(env, execCtx, {
        db,
        user,
        tenant,
        request: c.req.raw,
        ocToken,
      });
    }

    // ── Exposure Layers ───────────────────────────────────────────

    const apiRouter = new ApiRouter(registry, authMiddleware.middleware(), {
      hiddenModules: features.externalApi ? ["external"] : [],
    });
    const mcpAdapter = new McpServerAdapter(registry, contextFromHono);
    const scheduler = new Scheduler(registry, contextFromEnv);
    const queueWorker = new QueueWorker(registry, contextFromEnv);

    mcpAdapter.registerTools(getActiveMcpServices());

    // ── Hono App ──────────────────────────────────────────────────

    const app = new Hono<{ Bindings: CloudflareBindings }>();

    // ── Global CORS ───────────────────────────────────────────────
    app.use("*", async (c, next) => {
      if (c.req.method === "OPTIONS") {
        return new Response(null, {
          status: 204,
          headers: {
            "Access-Control-Allow-Origin": "*",
            "Access-Control-Allow-Methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS",
            "Access-Control-Allow-Headers":
              "Content-Type, Authorization, Accept, Mcp-Method, Mcp-Name, MCP-Protocol-Version, Mcp-Session-Id",
            "Access-Control-Max-Age": "86400",
          },
        });
      }
      await next();
      c.header("Access-Control-Allow-Origin", "*");
    });

    if (renderer) {
      app.use(renderer);
    }

    if (globalMiddleware) {
      for (const mw of globalMiddleware) {
        app.use(mw);
      }
    }

    // ── Per-Request Init Middleware ───────────────────────────────

    let envValidated = false;
    let jwksConfigured = false;
    app.use("*", async (c, next) => {
      if (!envValidated) {
        const result = registry.validateEnv(c.env as unknown as Record<string, unknown>);
        if (!result.success) {
          for (const err of result.errors) {
            console.error(`[Startup] ${err.message}`);
          }
        }
        envValidated = true;
      }

      if (!jwksConfigured) {
        const jwksUrl = (c.env as any).JWKS_URL as string | undefined;
        if (jwksUrl) {
          authMiddleware.configureJwks({
            jwksUrl,
            issuer: (c.env as any).JWKS_ISSUER,
            audience: (c.env as any).JWKS_AUDIENCE,
            apiTokenJwksUrl: (c.env as any).API_TOKEN_JWKS_URL,
          });
        }
        jwksConfigured = true;
      }

      // A fresh DB client per request, only when the app has a database
      if ((c.env as any).DATABASE_URL) {
        const db = createDrizzleClient(c.env as any);
        (c as any).set("db", db);
      }

      await next();
    });

    // ── External API (Builduo's admin channel, JWKS) ──────────────

    if (features.externalApi) {
      let jwksAuth: JwksAuthMiddleware | null = null;

      app.use("/api/external/*", async (c, next) => {
        const env = c.env as CloudflareBindings;
        const jwksUrl = (env as any).JWKS_URL as string | undefined;

        if (!jwksUrl) {
          return c.json(
            { error: "CONFIGURATION_ERROR", message: "JWKS_URL not configured" },
            500,
          );
        }

        if (!jwksAuth) {
          // Builduo-only admin channel: user-created API tokens are not accepted here
          jwksAuth = new JwksAuthMiddleware({
            jwksUrl,
            issuer: (env as any).JWKS_ISSUER,
            audience: (env as any).JWKS_AUDIENCE,
            apiTokenJwksUrl: (env as any).API_TOKEN_JWKS_URL,
          });
        }

        return jwksAuth.middleware()(c, async () => {
          const claims = JwksAuthMiddleware.getClaimsFromContext(c);
          if (claims) {
            const jwksUser: AuthUser = {
              id: claims.sub,
              email: (claims.email as string) || "",
              name: (claims.name as string) || undefined,
              authSource: "jwks",
              jwksPermissions: claims.permissions ?? [],
              projectId: claims.projectId,
              jwksClaims: claims,
            };
            (c as any).set("authUser", jwksUser);
          }
          await next();
        });
      });

      // Liveness for Builduo's deploy checks
      app.get("/api/external/health", (c) => c.json({ ok: true }));

      // The tools this app serves, with input schemas (dashboard Tools tab)
      app.get("/api/external/tools", (c) =>
        c.json({
          tools: getActiveMcpServices().map((s) => {
            let inputSchema: unknown = null;
            try {
              inputSchema = z.toJSONSchema(s.inputSchema as z.ZodType);
            } catch {
              inputSchema = null;
            }
            return {
              name: s.exposure.mcp!.name,
              description: s.exposure.mcp!.description,
              inputSchema,
            };
          }),
        }),
      );

      // ── File upload (multipart/form-data → R2) ─────────────────
      app.post("/api/external/upload", async (c) => {
        const env = c.env as CloudflareBindings;
        const bucket = (env as any).R2_BUCKET as R2Bucket | undefined;

        if (!bucket) {
          return c.json({ error: "R2_BUCKET binding not configured" }, 500);
        }

        const formData = await c.req.formData();
        const file = formData.get("file");

        if (!file || !(file instanceof File)) {
          return c.json({ error: "Missing 'file' field in form data" }, 400);
        }

        const buffer = await file.arrayBuffer();
        const ext = file.name.split(".").pop() || "bin";
        const key = `uploads/${crypto.randomUUID()}.${ext}`;

        await bucket.put(key, buffer, {
          httpMetadata: { contentType: file.type || "application/octet-stream" },
          customMetadata: { originalName: file.name },
        });

        return c.json({ key, name: file.name, size: file.size, mimeType: file.type });
      });

      // ── OpenConnector per-user token ingest (from Builduo) ──────
      // The user is identified ONLY by the JWKS-verified claims.sub.
      const ocTokenBody = z.object({ token: z.string().min(1) });

      app.post("/api/external/oc-tokens", async (c) => {
        const claims = JwksAuthMiddleware.getClaimsFromContext(c);
        if (!claims) return c.json({ error: "Unauthorized" }, 401);

        const parsed = ocTokenBody.safeParse(await c.req.json().catch(() => null));
        if (!parsed.success) return c.json({ error: "Invalid body" }, 400);
        const { token } = parsed.data;

        const db = ((c as any).get("db") as DrizzleClient | null) ?? null;
        if (!db) return c.json({ error: "Database not configured" }, 500);

        await db.execute(sql`
          INSERT INTO oc_tokens (user_id, token, updated_at)
          VALUES (${claims.sub}, ${token}, NOW())
          ON CONFLICT (user_id) DO UPDATE SET token = ${token}, updated_at = NOW()
        `);

        return c.json({ success: true });
      });

      app.delete("/api/external/oc-tokens", async (c) => {
        const claims = JwksAuthMiddleware.getClaimsFromContext(c);
        if (!claims) return c.json({ error: "Unauthorized" }, 401);

        const db = ((c as any).get("db") as DrizzleClient | null) ?? null;
        if (!db) return c.json({ error: "Database not configured" }, 500);

        await db.execute(sql`DELETE FROM oc_tokens WHERE user_id = ${claims.sub}`);

        return c.json({ success: true });
      });

      // ── Scheduled task runner (from Builduo) ────────────────────
      const runJobBody = z.object({
        handler: z.string().min(1),
        payload: z.record(z.string(), z.unknown()).optional(),
      });

      app.post("/api/external/run-job", async (c) => {
        const claims = JwksAuthMiddleware.getClaimsFromContext(c);
        if (!claims) return c.json({ error: "Unauthorized" }, 401);

        const parsed = runJobBody.safeParse(await c.req.json().catch(() => null));
        if (!parsed.success) return c.json({ error: "Invalid body" }, 400);

        const ctx = await contextFromHono(c);
        const result = await queueWorker.runJob(parsed.data.handler, parsed.data.payload ?? {}, ctx);

        if (result.ok) return c.json({ success: true });
        return c.json({ error: result.error }, result.status as 404 | 500);
      });

      // Queue-only service names, so Builduo can validate a schedule's handler
      app.get("/api/external/queue-services", async (c) => {
        const claims = JwksAuthMiddleware.getClaimsFromContext(c);
        if (!claims) return c.json({ error: "Unauthorized" }, 401);

        return c.json({
          services: registry.getQueueServices().map((s) => s.exposure.queue!.name),
        });
      });
    }

    // ── API Routes ────────────────────────────────────────────────

    const apiApp = apiRouter.buildRoutes(contextFromHono);
    app.route("/", apiApp);

    // ── Queue Job Dispatch ────────────────────────────────────────

    app.post("/__jobs", async (c) => {
      const env = c.env as CloudflareBindings;
      const execCtx = c.executionCtx as ExecutionContext;
      return queueWorker.handleJobRequest(c.req.raw, env, execCtx);
    });

    // ── MCP Endpoint (behind the Builduo gateway) ─────────────────

    if (features.mcp) {
      app.all(
        "/mcp",
        async (c, next) => {
          try {
            const identity = await verifyGatewayRequest(
              c.req.raw,
              gatewaySecrets(c.env as unknown as Record<string, unknown>),
            );
            const user: AuthUser = {
              id: identity.id,
              email: identity.email,
              name: identity.name || undefined,
              authSource: "gateway",
              scopes: identity.scopes,
              clientId: identity.clientId,
            };
            (c as any).set("authUser", user);
            (c as any).set("tenant", { id: identity.tenant });
            return next();
          } catch (err) {
            if (!(err instanceof GatewayAuthError)) throw err;
            if (err.code === "NOT_CONFIGURED") console.error(`[mcp] ${err.message}`);
            // The gateway is the only way in; there is nothing for a client to retry here
            return c.json({ error: "unauthorized", error_description: err.message }, 401);
          }
        },
        (c) => mcpAdapter.handleRequest(c),
      );
    }

    // ── Return Built App ──────────────────────────────────────────

    return {
      app,
      scheduled: (controller, env, ctx) => scheduler.handleScheduled(controller, env, ctx),
      queue: (batch, env, ctx) => queueWorker.handleQueue(batch, env, ctx),
      registry,
    };
  }
}
