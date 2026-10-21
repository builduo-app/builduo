import { sql } from "drizzle-orm";
import { z } from "zod";
import { Hono } from "hono";
import type { MiddlewareHandler, Context } from "hono";
import type { ModuleConfig } from "./types.js";
import type { ServiceContext } from "./types.js";
import type { AuthUser } from "./auth.js";
import type { PermissionResolver } from "./rbac.js";
import type { DrizzleClient } from "./database.js";
import { ModuleRegistry } from "./registry.js";
import { ApiRouter } from "./api-router.js";
import { McpServerAdapter } from "./mcp-server.js";
import { Scheduler } from "./scheduler.js";
import { QueueWorker } from "./queue-worker.js";
import { AuthMiddleware } from "./auth.js";
import { RbacMiddleware } from "./rbac.js";
import { createServiceContext } from "./context.js";
import { createDrizzleClient } from "./database.js";
import { buildToolDefinitions } from "./orchestrator-helpers.js";
import {
  protectedResourceHandler,
  authServerMetadataHandler,
  mcpBearerAuth,
} from "./mcp-auth.js";
import { JwksAuthMiddleware } from "./jwks-auth.js";
import { WebSocketServiceDO } from "./ws-service-do.js";

// ── Types ───────────────────────────────────────────────────────────

/** Feature flags — toggle entire subsystems on/off */
export interface AppFeatures {
  /** Mount the /mcp endpoint (MCP tool server with OAuth) */
  mcp?: boolean;
  /** Mount /api/external/* routes (JWKS-authenticated external API) */
  externalApi?: boolean;
  /** Mount /chat WebSocket endpoint (AI orchestrator) */
  chat?: boolean;
  /** Mount /api/auth/* and auth pages (/login, /signup) */
  auth?: boolean;
  /** Allowlist of MCP tool names exposed to orchestrator + /mcp endpoint. If undefined, all MCP-capable services are exposed. */
  mcpTools?: string[];
}

/** AI orchestrator settings */
export interface AppOrchestratorConfig {
  /** System prompt prepended to every AI conversation */
  systemPrompt: string;
  /** Workers AI model identifier */
  model: string;
  /** Max tool-call rounds before forcing a text response */
  maxToolRounds: number;
}

/**
 * Auth handler shape that the application provides.
 * The framework doesn't depend on better-auth directly — it only
 * needs this interface to wire up routes.
 */
export interface AuthHandler {
  /** Handle any auth request (sign-in, sign-up, session, etc.) */
  handler: (request: Request) => Response | Promise<Response>;
  /** API for programmatic session access */
  api: {
    getSession: (ctx: { headers: Headers }) => Promise<any>;
  };
}

/** Factory that creates an auth handler from the environment bindings */
export type CreateAuthFn = (env: any) => AuthHandler;

/** Optional password decryption function for client-side encryption */
export type DecryptPasswordFn = (
  encryptedPassword: string,
  privateKey: any,
) => Promise<string>;

/** Optional page render callbacks for auth pages */
export interface AuthPages {
  login?: (c: Context) => Response | Promise<Response>;
  signup?: (c: Context) => Response | Promise<Response>;
}

/** Configuration passed to the AppBuilder */
export interface AppBuilderConfig {
  /** Display name for the application */
  name?: string;

  /** Modules to register with the framework */
  modules: ModuleConfig[];

  /** Feature flags */
  features: AppFeatures;

  /** AI orchestrator settings (required if features.chat is true) */
  orchestrator?: AppOrchestratorConfig;

  // ── User-provided hooks ─────────────────────────────────────────

  /**
   * Factory that creates an auth handler from env bindings.
   * Required if features.auth or features.mcp is true.
   */
  createAuth?: CreateAuthFn;

  /**
   * Optional password decryption function.
   * When provided, the framework intercepts email sign-up/sign-in
   * requests and decrypts the password before forwarding to the auth handler.
   */
  decryptPassword?: DecryptPasswordFn;

  /**
   * Permission resolver for RBAC.
   * If not provided, RBAC middleware is disabled.
   */
  permissionResolver?: PermissionResolver;

  /**
   * Auth page render callbacks.
   * If not provided, /login and /signup routes are not mounted.
   */
  pages?: AuthPages;

  /**
   * Hono renderer middleware (e.g. jsxRenderer).
   * Applied globally if provided.
   */
  renderer?: MiddlewareHandler;

  /**
   * Additional middleware to apply before all routes.
   * Useful for CORS, logging, etc.
   */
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
 * Builds a fully-wired Hono application from declarative configuration.
 *
 * Encapsulates all the "infrastructure plumbing" that every app on the
 * platform needs: auth routes, MCP endpoint, JWKS external API,
 * AI orchestrator chat, queue dispatch, env validation, etc.
 *
 * The boilerplate only needs to provide app-specific implementations
 * (auth factory, pages, permission resolver) and the builder handles
 * the rest.
 */
export class AppBuilder {
  build(config: AppBuilderConfig): BuiltApp {
    const {
      modules,
      features,
      orchestrator,
      createAuth,
      decryptPassword,
      permissionResolver,
      pages,
      renderer,
      globalMiddleware,
    } = config;

    // ── Module Registry ───────────────────────────────────────────

    const registry = new ModuleRegistry();
    for (const mod of modules) {
      registry.register(mod);
    }

    // ponytail: single filter point for the mcpTools allowlist.
    // If mcpTools is defined, only named tools are exposed; otherwise all.
    const getActiveMcpServices = () => {
      const all = registry.getMcpServices();
      if (!features.mcpTools) return all;
      return all.filter(s => features.mcpTools!.includes(s.exposure.mcp!.name));
    };

    // ── Auth & RBAC Setup ─────────────────────────────────────────

    // ponytail: per-request DB + auth stored in Hono context to avoid
    // "Cannot perform I/O on behalf of a different request" errors from
    // shared mutable closures across concurrent requests.
    // The RBAC middleware passes db from c.get("db") directly to the resolver.

    const authMiddleware = new AuthMiddleware({
      // ponytail: this getSession is only used for session-auth lookups.
      // We set the real implementation per-request via (authMiddleware as any).auth
      // in the init middleware below. Safe: Workers are single-threaded and
      // the assignment happens before the first await in the same middleware chain.
      getSession: async () => null,
    });

    const rbacMiddleware = permissionResolver
      ? new RbacMiddleware({
          async resolvePermissions(userId: string, db?: any) {
            if (!db) return [];
            return permissionResolver.resolvePermissions(userId, db);
          },
          resolvePermissionsWithScope: permissionResolver.resolvePermissionsWithScope
            ? async (userId: string, db?: any) => {
                if (!db) return [];
                return permissionResolver.resolvePermissionsWithScope!(userId, db);
              }
            : undefined,
        })
      : undefined;

    // ── Context Factories ─────────────────────────────────────────

    function contextFromEnv(env: CloudflareBindings, ctx: ExecutionContext): ServiceContext {
      return createServiceContext(env, ctx);
    }

    async function contextFromHono(c: Context): Promise<ServiceContext> {
      const env = c.env as CloudflareBindings;
      const execCtx = c.executionCtx as ExecutionContext;
      const user = AuthMiddleware.getUserFromContext(c);
      const dataScope = RbacMiddleware.getDataScope(c);
      const db = (c as any).get("db") as DrizzleClient | null ?? null;

      // Single choke point: look up the per-user OC token keyed by the
      // session/JWKS-verified user. userId comes ONLY from the verified
      // context here — handler code never supplies it.
      let ocToken: string | undefined;
      if (user?.id && db) {
        try {
          const result = (await db.execute(
            sql`SELECT token FROM oc_tokens WHERE user_id = ${user.id}`,
          )) as unknown as Array<{ token: string }>;
          ocToken = result[0]?.token;
        } catch {
          // No oc_tokens table (older projects) or lookup failure → no oomol client.
          ocToken = undefined;
        }
      }

      return createServiceContext(env, execCtx, {
        db,
        user,
        request: c.req.raw,
        dataScope,
        ocToken,
      });
    }

    // ── Shadow-user upsert for JWKS-authenticated requests ──────
    // ponytail: ensures FK constraints hold when Builduo calls child
    // apps via JWKS. Uses raw SQL because the framework doesn't import
    // project-level schema objects. Ceiling: assumes better-auth's
    // "users" table with (id, name, email) — if a project renames it,
    // this needs a config option.

    async function ensureShadowUser(user: AuthUser, db: DrizzleClient): Promise<void> {
      try {
        await db.execute(sql`
          INSERT INTO users (id, name, email, email_verified, created_at, updated_at)
          VALUES (
            ${user.id},
            ${user.name || "External User"},
            ${user.email || `${user.id}@jwks.external`},
            false,
            NOW(),
            NOW()
          )
          ON CONFLICT (id) DO NOTHING
        `);
      } catch (e) {
        console.warn("[framework] shadow-user upsert failed:", e);
      }
    }

    const authWithShadowUser: MiddlewareHandler = async (c, next) => {
      return authMiddleware.middleware()(c, async () => {
        // If JWKS-authenticated, ensure user row exists in the DB
        const authedUser = AuthMiddleware.getUserFromContext(c);
        const db = (c as any).get("db") as DrizzleClient | null ?? null;
        if (authedUser?.authSource === "jwks" && db) {
          await ensureShadowUser(authedUser, db);
        }
        return next();
      });
    };

    // ── Exposure Layers ───────────────────────────────────────────

    const apiRouter = new ApiRouter(registry, authWithShadowUser, rbacMiddleware, {
      hiddenModules: features.externalApi ? ["external"] : [],
    });
    const mcpAdapter = new McpServerAdapter(registry, contextFromHono);
    const scheduler = new Scheduler(registry, contextFromEnv);
    const queueWorker = new QueueWorker(registry, contextFromEnv);

    mcpAdapter.registerTools(getActiveMcpServices());

    // Register WebSocket handlers
    for (const service of registry.getApiServices()) {
      if (service.exposure.api?.transport === "websocket" && service.websocket) {
        WebSocketServiceDO.registerHandler(
          service.exposure.api.path,
          service.websocket,
          () => contextFromEnv({} as CloudflareBindings, {} as ExecutionContext),
        );
      }
    }

    // ── Hono App ──────────────────────────────────────────────────

    const app = new Hono<{ Bindings: CloudflareBindings }>();

    // ── Global CORS ───────────────────────────────────────────────
    // Required for Builduo dashboard cross-origin calls to /mcp, /agents/configure, etc.
    app.use("*", async (c, next) => {
      if (c.req.method === "OPTIONS") {
        return new Response(null, {
          status: 204,
          headers: {
            "Access-Control-Allow-Origin": "*",
            "Access-Control-Allow-Methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS",
            "Access-Control-Allow-Headers": "Content-Type, Authorization, Accept, Mcp-Method, Mcp-Name, MCP-Protocol-Version",
            "Access-Control-Max-Age": "86400",
          },
        });
      }
      await next();
      c.header("Access-Control-Allow-Origin", "*");
    });

    // Apply renderer if provided
    if (renderer) {
      app.use(renderer);
    }

    // Apply global middleware
    if (globalMiddleware) {
      for (const mw of globalMiddleware) {
        app.use(mw);
      }
    }

    // ── Auth Pages & Handler ──────────────────────────────────────

    if (features.auth && createAuth) {
      // Mount auth pages if provided
      if (pages?.login) {
        app.get("/login", pages.login);
      }
      if (pages?.signup) {
        app.get("/signup", pages.signup);
      }

      // Expose the public key so the client can encrypt passwords
      app.get("/api/auth/public-key", (c) => {
        const publicKey = (c.env as any).PASSWORD_PUBLIC_KEY;
        if (!publicKey) {
          return c.json({ error: "Password encryption not configured" }, 500);
        }
        return c.json({ publicKey: JSON.parse(publicKey) });
      });

      // Intercept email/password requests to decrypt the password before
      // forwarding to the auth handler.
      //
      // ponytail: we only touch the body for the two POST email-auth routes.
      // For everything else (session, sign-out, GET, OAuth callbacks) we forward
      // c.req.raw UNTOUCHED — reading its body here would lock the stream and
      // break better-auth with "ReadableStream is currently locked to a reader".
      app.on(["GET", "POST"], "/api/auth/*", async (c) => {
        const auth = createAuth(c.env);
        const privateKeyRaw = (c.env as any).PASSWORD_PRIVATE_KEY;

        const url = new URL(c.req.url);
        const isEmailAuth =
          url.pathname === "/api/auth/sign-up/email" ||
          url.pathname === "/api/auth/sign-in/email";

        // Not an encryptable email-auth POST → forward the original request as-is.
        if (!(isEmailAuth && c.req.method === "POST" && privateKeyRaw && decryptPassword)) {
          return auth.handler(c.req.raw);
        }

        // From here we must read the body, so we can no longer forward c.req.raw
        // (its stream gets consumed). Rebuild a fresh Request from the parsed body.
        // Headers are untouched above, so c.req.raw.headers is still safe to reuse.
        let body: any;
        try {
          body = await c.req.json();
        } catch {
          // Empty/invalid JSON — nothing to decrypt and the stream is now spent.
          // Forward with no body rather than handing over a locked raw request.
          return auth.handler(
            new Request(c.req.raw.url, { method: c.req.raw.method, headers: c.req.raw.headers }),
          );
        }

        if (body?.password && body?.encrypted) {
          try {
            const privateKey = JSON.parse(privateKeyRaw);
            body.password = await decryptPassword(body.password, privateKey);
          } catch (e) {
            // Decryption/key failure — forward the payload unchanged (minus the
            // flag) so a non-encrypted fallback client still works.
            console.error("Password decryption failed:", e);
          }
        }

        const { encrypted, ...rest } = body;
        return auth.handler(
          new Request(c.req.raw.url, {
            method: c.req.raw.method,
            headers: c.req.raw.headers,
            body: JSON.stringify(rest),
          }),
        );
      });
    }

    // ── MCP OAuth Discovery ───────────────────────────────────────

    if (features.mcp) {
      app.get("/.well-known/oauth-protected-resource", protectedResourceHandler());
      app.get("/.well-known/oauth-authorization-server", authServerMetadataHandler());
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

      // Configure JWKS for dual-auth (allows Builduo to call any API route)
      if (!jwksConfigured) {
        const jwksUrl = (c.env as any).JWKS_URL as string | undefined;
        if (jwksUrl) {
          authMiddleware.configureJwks({
            jwksUrl,
            issuer: (c.env as any).JWKS_ISSUER,
            audience: (c.env as any).JWKS_AUDIENCE,
          });
        }
        jwksConfigured = true;
      }

      // Create a fresh DB client per-request — stored in Hono context
      // so concurrent requests never share a client instance.
      if ((c.env as any).DATABASE_URL) {
        const db = createDrizzleClient(c.env as any);
        (c as any).set("db", db);
      }

      // Patch auth per-request so session lookups use the correct env bindings
      if (createAuth) {
        const auth = createAuth(c.env);
        (authMiddleware as any).auth = { getSession: (ctx: { headers: Headers }) => auth.api.getSession(ctx) };
      }

      await next();
    });

    // ── External API (JWKS) ───────────────────────────────────────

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
          jwksAuth = new JwksAuthMiddleware({
            jwksUrl,
            issuer: (env as any).JWKS_ISSUER,
            audience: (env as any).JWKS_AUDIENCE,
          });
        }

        return jwksAuth.middleware()(c, async () => {
          // Synthesize AuthUser from JWKS claims so ctx.user is populated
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

            const db = (c as any).get("db") as DrizzleClient | null ?? null;
            if (db) {
              await ensureShadowUser(jwksUser, db);
            }
          }
          await next();
        });
      });
    }

    // ── File Upload (multipart/form-data → R2) ─────────────────────
    // Accepts multipart with a "file" field, stores it in R2_BUCKET,
    // and returns the object key. Used by Builduo to proxy user-attached
    // files through the orchestrator to the worker.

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

    // ── OpenConnector per-user token ingest (from Builduo) ────────
    // The user is identified ONLY by the JWKS-verified claims.sub — never
    // from the request body — so a project owner cannot forge another
    // member's token row.
    const ocTokenBody = z.object({ token: z.string().min(1) });

    app.post("/api/external/oc-tokens", async (c) => {
      const claims = JwksAuthMiddleware.getClaimsFromContext(c);
      if (!claims) return c.json({ error: "Unauthorized" }, 401);

      const parsed = ocTokenBody.safeParse(await c.req.json().catch(() => null));
      if (!parsed.success) return c.json({ error: "Invalid body" }, 400);
      const { token } = parsed.data;

      const db = (c as any).get("db") as DrizzleClient | null ?? null;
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

      const db = (c as any).get("db") as DrizzleClient | null ?? null;
      if (!db) return c.json({ error: "Database not configured" }, 500);

      await db.execute(sql`DELETE FROM oc_tokens WHERE user_id = ${claims.sub}`);

      return c.json({ success: true });
    });

    // ── Orchestrator-scheduled task runner (from Builduo) ─────────
    // Runs a named queue-service handler AS the JWKS-verified user, so the
    // handler's ctx.user / ctx.oomol resolve to that user. Called by Builduo's
    // RunProjectTask job when a scheduled task fires. The user is identified
    // ONLY by claims.sub — the context is built via contextFromHono.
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

    // ── Queue-services listing (for eager handler validation) ─────
    // Queue-only services are NOT part of the MCP surface, so the orchestrator
    // can't discover their names via /mcp. This lets Builduo validate a
    // `handler` name at schedule-creation time.
    app.get("/api/external/queue-services", async (c) => {
      const claims = JwksAuthMiddleware.getClaimsFromContext(c);
      if (!claims) return c.json({ error: "Unauthorized" }, 401);

      return c.json({
        services: registry.getQueueServices().map((s) => s.exposure.queue!.name),
      });
    });

    // ── API Routes ────────────────────────────────────────────────

    const apiApp = apiRouter.buildRoutes(contextFromHono);
    app.route("/", apiApp);

    // ── Queue Job Dispatch ────────────────────────────────────────

    app.post("/__jobs", async (c) => {
      const env = c.env as CloudflareBindings;
      const execCtx = c.executionCtx as ExecutionContext;
      return queueWorker.handleJobRequest(c.req.raw, env, execCtx);
    });

    // ── MCP Endpoint ──────────────────────────────────────────────

    if (features.mcp) {
      app.all("/mcp", async (c, next) => {
        // Try session auth first (standard MCP OAuth flow).
        // Skipped when auth is disabled (no createAuth) — JWKS still works below,
        // so Builduo can reach MCP even on auth-less projects.
        if (createAuth) {
          const auth = createAuth(c.env);
          const session = await auth.api.getSession({ headers: c.req.raw.headers });

          if (session?.user) {
            (c as any).set("authUser", { ...session.user, authSource: "session" });
            return next();
          }
        }

        // Fall back to JWKS Bearer token (Builduo calling MCP)
        const authHeader = c.req.header("Authorization");
        const token = authHeader?.startsWith("Bearer ") ? authHeader.slice(7) : null;
        if (token && authMiddleware["jwksClient"]) {
          try {
            const claims = await authMiddleware["jwksClient"].verify(token);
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

            const db = (c as any).get("db") as DrizzleClient | null ?? null;
            if (db) {
              await ensureShadowUser(jwksUser, db);
            }

            return next();
          } catch {
            // JWKS verification failed — fall through to 401
          }
        }

        const resourceMetadataUrl = `${new URL(c.req.url).origin}/.well-known/oauth-protected-resource`;
        c.header("WWW-Authenticate", `Bearer resource_metadata="${resourceMetadataUrl}"`);
        return c.json(
          { error: "invalid_token", error_description: "Authorization required" },
          401,
        );
      }, (c) => mcpAdapter.handleRequest(c));
    }

    // ── AI Orchestrator Chat ──────────────────────────────────────

    if (features.chat && orchestrator) {

      // Internal endpoint: DO fetches available tool definitions on first chat.
      // No auth — only reachable via the WORKER service binding (internal network).
      app.get("/__agent_tools", (c) => {
        const tools = buildToolDefinitions(getActiveMcpServices());
        return c.json({
          tools,
          config: {
            systemPrompt: orchestrator.systemPrompt,
            model: orchestrator.model,
            maxToolRounds: orchestrator.maxToolRounds,
          },
        });
      });

      // Internal endpoint for DO → Worker tool execution callback
      app.post("/__tool_execute", async (c) => {
        const body = await c.req.json() as {
          toolCallId: string;
          name: string;
          arguments: Record<string, unknown>;
          userId?: string;
        };

        console.log(`[__tool_execute] Tool: ${body.name}, Args:`, JSON.stringify(body.arguments), `User: ${body.userId ?? "none"}`);

        const env = c.env as CloudflareBindings;
        const execCtx = c.executionCtx as ExecutionContext;

        // Build a service context with the user from the tool call
        const user: AuthUser | undefined = body.userId ? { id: body.userId } as AuthUser : undefined;
        const db = (env as any).DATABASE_URL ? createDrizzleClient(env as any) : null;

        // Shadow-user upsert for tool execution (user may come from JWKS-authed chat session)
        if (user && db) {
          await ensureShadowUser(user as AuthUser, db);
        }

        const serviceCtx = createServiceContext(env, execCtx, { db, user });

        const mcpServices = getActiveMcpServices();
        console.log(`[__tool_execute] Available tools: ${mcpServices.map(s => s.exposure.mcp?.name).join(", ")}`);

        const service = mcpServices.find((s) => s.exposure.mcp?.name === body.name);

        if (!service) {
          console.error(`[__tool_execute] Tool not found: ${body.name}`);
          return c.json({ error: `Unknown tool: ${body.name}` }, 404);
        }

        try {
          const parseResult = await service.inputSchema.safeParseAsync(body.arguments);
          if (!parseResult.success) {
            console.error(`[__tool_execute] Validation failed for ${body.name}:`, parseResult.error.message);
            return c.json({ error: `Validation error: ${parseResult.error.message}` }, 400);
          }

          const result = await service.handler(serviceCtx, parseResult.data);
          console.log(`[__tool_execute] Success for ${body.name}:`, JSON.stringify(result));
          return c.json({ result });
        } catch (err) {
          const message = err instanceof Error ? err.message : "Tool execution failed";
          console.error(`[__tool_execute] Error in ${body.name}:`, err);
          return c.json({ error: message }, 500);
        }
      });

      // Push tool definitions + config to an agent instance.
      // Called before WebSocket upgrade or programmatic turns (Telegram).
      // POST /agents/configure/:userId
      app.post("/agents/configure/:userId", authWithShadowUser, async (c) => {
        const env = c.env as CloudflareBindings;
        const userId = c.req.param("userId");

        const id = env.ORCHESTRATOR.idFromName(userId);
        const stub = env.ORCHESTRATOR.get(id) as any;

        // Read dynamic config overrides (pushed by builduo at runtime)
        let dynamicConfig: { systemPrompt?: string; enabledTools?: string[] | null } = {};
        try {
          const configId = env.ORCHESTRATOR.idFromName("__dynamic_config__");
          const configStub = env.ORCHESTRATOR.get(configId) as any;
          dynamicConfig = await configStub.getConfig();
        } catch { /* fallback to static config */ }

        // Push tool definitions from the registry
        const tools = buildToolDefinitions(getActiveMcpServices());
        await stub.setToolDefinitions(tools);

        // Push config — dynamic overrides take precedence over static
        await stub.updateConfig({
          systemPrompt: dynamicConfig.systemPrompt ?? orchestrator.systemPrompt,
          model: orchestrator.model,
          maxToolRounds: orchestrator.maxToolRounds,
          enabledTools: dynamicConfig.enabledTools,
        });

        // Store userId for tool execution auth context
        await stub.setUserId(userId);

        return c.json({ ok: true });
      });

      // Retrieve chat history for an agent instance.
      // GET /api/external/orchestrator/history/:userId
      // JWKS-authenticated — used by Builduo to fetch conversation messages.
      app.get("/api/external/orchestrator/history/:userId", authWithShadowUser, async (c) => {
        const env = c.env as CloudflareBindings;
        const userId = c.req.param("userId");

        const id = env.ORCHESTRATOR.idFromName(userId);
        const stub = env.ORCHESTRATOR.get(id) as any;

        const messages = await stub.getHistory();

        return c.json({ messages });
      });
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
