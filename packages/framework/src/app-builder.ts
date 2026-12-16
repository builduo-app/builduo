import type { PageDefinition } from "./page.js";
import { z } from "zod";
import { Hono } from "hono";
import type { MiddlewareHandler, Context } from "hono";
import type { ModuleConfig } from "./types.js";
import type { ServiceContext } from "./types.js";
import type { DrizzleClient } from "./database.js";
import { ModuleRegistry } from "./registry.js";
import { API_PREFIX, HttpRouter, apiError } from "./http-router.js";
import { McpServerAdapter } from "./mcp-server.js";
import { Scheduler } from "./scheduler.js";
import { QueueWorker } from "./queue-worker.js";
import { authenticate, userFromContext } from "./auth.js";
import { createServiceContext } from "./context.js";
import { databaseFromEnv } from "./database.js";
import { BUILDUO_PRINCIPAL } from "./gateway-auth.js";
import { isBuilduoConnected, platformOf } from "./platform.js";
import { builduoOrigin } from "./notify.js";

// ── Types ───────────────────────────────────────────────────────────

/** Feature flags — toggle entire subsystems on/off */
export interface AppFeatures {
  /** Mount the /mcp endpoint, reached through a gateway that signs identity headers */
  mcp?: boolean;
  /**
   * Mount /api/external/* routes (Builduo's admin channel; the gateway checks Builduo's token and
   * signs the `builduo` principal). Only served when the app is connected to Builduo (see `builduo`).
   */
  externalApi?: boolean;
  /**
   * Connected to Builduo: the admin channel, ctx.oomol and ctx.notify through Builduo. Unset, the
   * BUILDUO_CONNECTED env var decides (Builduo sets it on the apps it hosts); off by default, so a
   * self-hosted app never calls Builduo.
   */
  builduo?: boolean;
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

  /** The app's pages (`page({...})`): public HTML routes outside /api and /mcp. */
  pages?: PageDefinition[];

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
    const pages = config.pages ?? [];
    const seenPages = new Set<string>();
    for (const p of pages) {
      if (p?.kind !== "page") throw new Error("pages: every entry must come from page({...})");
      const key = `${p.method} ${p.path}`;
      if (seenPages.has(key)) throw new Error(`pages: ${key} is defined twice`);
      seenPages.add(key);
    }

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

    // ── Context Factories ─────────────────────────────────────────

    const connected = (env: unknown) => isBuilduoConnected(env, features);

    function contextFromEnv(env: CloudflareBindings, ctx: ExecutionContext): ServiceContext {
      return createServiceContext(env, ctx, { builduoConnected: connected(env) });
    }

    async function contextFromHono(c: Context): Promise<ServiceContext> {
      const env = c.env as CloudflareBindings;
      const execCtx = c.executionCtx as ExecutionContext;
      const user = userFromContext(c);
      const tenant = (c as any).get("tenant") as { id: string } | undefined;
      const db = ((c as any).get("db") as DrizzleClient | null) ?? null;

      return createServiceContext(env, execCtx, {
        db,
        user,
        tenant,
        request: c.req.raw,
        builduoConnected: connected(env),
      });
    }

    // ── Exposure Layers ───────────────────────────────────────────

    const httpRouter = new HttpRouter(registry.getHttpServices());
    const mcpAdapter = new McpServerAdapter(registry, contextFromHono);
    const scheduler = new Scheduler(registry, contextFromEnv);
    const queueWorker = new QueueWorker(registry, contextFromEnv);

    mcpAdapter.registerTools(getActiveMcpServices());

    // ── Hono App ──────────────────────────────────────────────────

    const app = new Hono<{ Bindings: CloudflareBindings }>();

    // ── Global CORS ───────────────────────────────────────────────
    // Not on /api: the gateway answers preflights there and allows only the project's origins.
    const isApiPath = (path: string) => path === API_PREFIX || path.startsWith(`${API_PREFIX}/`);
    app.use("*", async (c, next) => {
      if (isApiPath(c.req.path)) return next();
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

      // A fresh DB client per request, only when the app has a database
      const platform = platformOf(c.env);
      if (platform.db) {
        (c as any).set("db", platform.db());
      } else {
        // Postgres (HYPERDRIVE or DATABASE_URL), else a D1 binding named DB
        const db = databaseFromEnv(c.env as unknown as Record<string, unknown>);
        if (db) (c as any).set("db", db);
      }

      await next();
    });

    // ── External API (Builduo's admin channel) ────────────────────
    // The gateway checks Builduo's admin token and signs the `builduo` principal (v2); a person's
    // identity is refused here, and the principal is refused everywhere else.

    if (features.externalApi) {
      app.use(`${API_PREFIX}/external/*`, async (c, next) => {
        // Not connected to Builduo: the admin channel doesn't exist
        if (!connected(c.env)) return c.json(apiError("NOT_FOUND", "Not found"), 404);
        const why = await authenticate(c, BUILDUO_PRINCIPAL);
        if (why) return c.json(apiError("UNAUTHORIZED", why), 401);
        await next();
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
              ...(s.exposure.mcp!.scopes ? { scopes: s.exposure.mcp!.scopes } : {}),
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
        // workers-types types FormData values as strings; uploads arrive as File at runtime
        const file: unknown = formData.get("file");

        if (!(file instanceof File)) {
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

      // ── Scheduled task runner (from Builduo) ────────────────────
      const runJobBody = z.object({
        handler: z.string().min(1),
        payload: z.record(z.string(), z.unknown()).optional(),
      });

      app.post("/api/external/run-job", async (c) => {
        const parsed = runJobBody.safeParse(await c.req.json().catch(() => null));
        if (!parsed.success) return c.json({ error: "Invalid body" }, 400);

        const ctx = await contextFromHono(c);
        const result = await queueWorker.runJob(parsed.data.handler, parsed.data.payload ?? {}, ctx);

        if (result.ok) return c.json({ success: true });
        return c.json({ error: result.error }, result.status as 404 | 500);
      });

      // Queue-only service names, so Builduo can validate a schedule's handler
      app.get("/api/external/queue-services", async (c) => {
        return c.json({
          services: registry.getQueueServices().map((s) => s.exposure.queue!.name),
        });
      });
    }

    // ── API Routes (/api, D39) and their OpenAPI document ──────────

    app.route("/", httpRouter.build(contextFromHono));
    // Anything else under /api is ours to answer, in the same envelope
    app.all(`${API_PREFIX}/*`, (c) => c.json(apiError("NOT_FOUND", `No route ${c.req.method} ${c.req.path}`), 404));

    // Public: the description frontends and code generators read (and Builduo, and the gateway)
    const documents = new Map<string, Record<string, unknown>>();
    const serveDocument = (c: Context) => {
      const env = c.env as Record<string, unknown>;
      // Builduo sets JWKS_AUDIENCE to the app's URL and BUILDUO_URL to its own origin (the OAuth
      // server); JWKS_ISSUER, when set, names the issuer exactly. Self-hosted: whatever is set.
      const issuer =
        typeof env?.JWKS_ISSUER === "string" && env.JWKS_ISSUER
          ? env.JWKS_ISSUER
          : connected(env)
            ? builduoOrigin(env ?? {}) ?? undefined
            : undefined;
      const docEnv = {
        appUrl: typeof env?.JWKS_AUDIENCE === "string" ? env.JWKS_AUDIENCE : undefined,
        issuer,
      };
      const key = `${docEnv.appUrl ?? ""}\n${docEnv.issuer ?? ""}`;
      let doc = documents.get(key);
      if (!doc) documents.set(key, (doc = httpRouter.document(docEnv, config.name ?? "API")));
      return c.json(doc);
    };
    app.get("/openapi.json", serveDocument);
    app.get("/doc", serveDocument);

    // ── Pages (public HTML; the gateway signs no one in here) ─────

    for (const p of pages) {
      app.on(p.method, p.path, async (c) => {
        // Pages are public: whatever reached here carries no caller (the gateway strips identity)
        const env = c.env as CloudflareBindings;
        const ctx = createServiceContext(env, c.executionCtx as ExecutionContext, {
          db: ((c as any).get("db") as DrizzleClient | null) ?? null,
          request: c.req.raw,
          builduoConnected: connected(env),
        });
        return p.handler(c, ctx);
      });
    }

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
          const why = await authenticate(c);
          // The gateway is the only way in; there is nothing for a client to retry here
          if (why) return c.json({ error: "unauthorized", error_description: why }, 401);
          return next();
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
