/**
 * Worker Entry Point
 *
 * This file is pure runtime plumbing — it reads app.config.ts and wires
 * everything up. You should rarely need to edit this file directly.
 * To change application behaviour, edit src/app.config.ts instead.
 */

import { Hono } from "hono";
import { renderer } from "./renderer";
import {
  ModuleRegistry,
  ApiRouter,
  McpServerAdapter,
  Scheduler,
  QueueWorker,
  AuthMiddleware,
  RbacMiddleware,
  createServiceContext,
  createDrizzleClient,
  buildToolDefinitions,
  protectedResourceHandler,
  authServerMetadataHandler,
  mcpBearerAuth,
  JwksAuthMiddleware,
} from "@buildee/framework";
import { WebSocketServiceDO } from "@buildee/framework/cloudflare";
import type { PermissionResolver, DrizzleClient, BetterAuthAPI } from "@buildee/framework";
import type { Context } from "hono";

import appConfig from "./app.config.js";

// ── Module Registry ─────────────────────────────────────────────────

const registry = new ModuleRegistry();
for (const mod of appConfig.modules) {
  registry.register(mod);
}

// ── Auth ────────────────────────────────────────────────────────────

import { createAuth } from "./lib/auth.js";

function makeBetterAuthAPI(env: CloudflareBindings): BetterAuthAPI {
  const auth = createAuth(env);
  return {
    getSession: (ctx) => auth.api.getSession(ctx) as any,
  };
}

let currentAuthApi: BetterAuthAPI = { getSession: async () => null };
const authMiddleware = new AuthMiddleware(
  { getSession: (ctx) => currentAuthApi.getSession(ctx) },
);

// ── RBAC ────────────────────────────────────────────────────────────

import { DrizzlePermissionResolver } from "./modules/rbac/resolver.js";

let cachedDb: DrizzleClient | null = null;

const permissionResolver: PermissionResolver = {
  async resolvePermissions(userId: string) {
    if (!cachedDb) return [];
    const resolver = new DrizzlePermissionResolver(cachedDb);
    return resolver.resolvePermissions(userId);
  },
};

const rbacMiddleware = new RbacMiddleware(permissionResolver);

// ── Context Factories ───────────────────────────────────────────────

function contextFromEnv(env: CloudflareBindings, ctx: ExecutionContext) {
  return createServiceContext(env, ctx);
}

function contextFromHono(c: Context) {
  const env = c.env as CloudflareBindings;
  const execCtx = c.executionCtx as ExecutionContext;
  const user = AuthMiddleware.getUserFromContext(c);
  return createServiceContext(env, execCtx, { db: cachedDb, user, request: c.req.raw });
}

// ── Exposure Layers ─────────────────────────────────────────────────

const apiRouter = new ApiRouter(registry, authMiddleware.middleware(), rbacMiddleware);
const mcpAdapter = new McpServerAdapter(registry, contextFromHono);
const scheduler = new Scheduler(registry, contextFromEnv);
const queueWorker = new QueueWorker(registry, contextFromEnv);

mcpAdapter.registerTools();

for (const service of registry.getApiServices()) {
  if (service.exposure.api?.transport === "websocket" && service.websocket) {
    WebSocketServiceDO.registerHandler(
      service.exposure.api.path,
      service.websocket,
      () => contextFromEnv({} as CloudflareBindings, {} as ExecutionContext),
    );
  }
}

// ── Hono App ────────────────────────────────────────────────────────

const app = new Hono<{ Bindings: CloudflareBindings }>();

app.use(renderer);
app.get("/", (c) => c.render(<h1>Hello!</h1>));

// ── Auth Pages & Handler ────────────────────────────────────────────

if (appConfig.features.auth) {
  // Lazy-import pages so they're tree-shaken when auth is disabled
  const { LoginPage } = await import("./pages/login.js");
  const { SignupPage } = await import("./pages/signup.js");
  const { decryptPassword } = await import("./lib/crypto.js");

  app.get("/login", (c) => c.render(<LoginPage />));
  app.get("/signup", (c) => c.render(<SignupPage />));

  // Expose the public key so the client can encrypt passwords
  app.get("/api/auth/public-key", (c) => {
    const publicKey = (c.env as any).PASSWORD_PUBLIC_KEY;
    if (!publicKey) {
      return c.json({ error: "Password encryption not configured" }, 500);
    }
    return c.json({ publicKey: JSON.parse(publicKey) });
  });

  // Intercept email/password requests to decrypt the password before
  // forwarding to better-auth
  app.on(["GET", "POST"], "/api/auth/*", async (c) => {
    const auth = createAuth(c.env);
    const privateKeyRaw = (c.env as any).PASSWORD_PRIVATE_KEY;

    // If this is a sign-up or sign-in email request with an encrypted password, decrypt it
    const url = new URL(c.req.url);
    const isEmailAuth =
      url.pathname === "/api/auth/sign-up/email" ||
      url.pathname === "/api/auth/sign-in/email";

    if (isEmailAuth && c.req.method === "POST" && privateKeyRaw) {
      try {
        const body = await c.req.json();
        if (body.password && body.encrypted) {
          const privateKey = JSON.parse(privateKeyRaw);
          const decryptedPassword = await decryptPassword(body.password, privateKey);
          // Rebuild the request with the decrypted password
          const { encrypted, ...rest } = body;
          const newBody = { ...rest, password: decryptedPassword };
          const newRequest = new Request(c.req.raw.url, {
            method: c.req.raw.method,
            headers: c.req.raw.headers,
            body: JSON.stringify(newBody),
          });
          return auth.handler(newRequest);
        }
      } catch (e) {
        // If decryption fails, fall through to normal handling
        // (supports non-encrypted clients as fallback)
        console.error("Password decryption failed:", e);
      }
    }

    return auth.handler(c.req.raw);
  });
}

// ── MCP OAuth Discovery ─────────────────────────────────────────────

if (appConfig.features.mcp) {
  app.get("/.well-known/oauth-protected-resource", protectedResourceHandler());
  app.get("/.well-known/oauth-authorization-server", authServerMetadataHandler());
}

// ── Per-Request Init Middleware ──────────────────────────────────────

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
  if (!cachedDb && (c.env as any).DATABASE_URL) {
    cachedDb = createDrizzleClient(c.env as any);
  }
  currentAuthApi = makeBetterAuthAPI(c.env);
  await next();
});

// ── API Routes ──────────────────────────────────────────────────────

const apiApp = apiRouter.buildRoutes(contextFromHono);
app.route("/", apiApp);

// ── Queue Job Dispatch (Workers for Platforms) ──────────────────────
// The queue-consumer router dispatches jobs here via POST /__jobs.
// This allows the user Worker to process queue messages without being
// a direct queue consumer (which isn't supported in dispatch namespaces).

app.post("/__jobs", async (c) => {
  const env = c.env as CloudflareBindings;
  const execCtx = c.executionCtx as ExecutionContext;
  return queueWorker.handleJobRequest(c.req.raw, env, execCtx);
});

// ── MCP Endpoint ────────────────────────────────────────────────────

if (appConfig.features.mcp) {
  app.all("/mcp", mcpBearerAuth(async (env, headers) => {
    const auth = createAuth(env);
    return auth.api.getSession({ headers }) as any;
  }), (c) => mcpAdapter.handleRequest(c));
}

// ── External API (JWKS) ─────────────────────────────────────────────

if (appConfig.features.externalApi) {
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

    return jwksAuth.middleware()(c, next);
  });
}

// ── AI Orchestrator Chat ────────────────────────────────────────────

if (appConfig.features.chat) {
  let orchestratorConfigured = false;

  app.all("/chat", async (c) => {
    const env = c.env as CloudflareBindings;
    const id = env.ORCHESTRATOR.idFromName("default");
    const stub = env.ORCHESTRATOR.get(id);

    if (!orchestratorConfigured) {
      const tools = buildToolDefinitions(registry.getMcpServices());
      await stub.fetch(new Request("https://orchestrator/configure", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          tools,
          config: {
            systemPrompt: appConfig.orchestrator.systemPrompt,
            model: appConfig.orchestrator.model,
            maxToolRounds: appConfig.orchestrator.maxToolRounds,
          },
        }),
      }));
      orchestratorConfigured = true;
    }

    return stub.fetch(c.req.raw);
  });
}

// ── Worker Exports ──────────────────────────────────────────────────

export default {
  fetch: app.fetch,
  scheduled: (
    controller: ScheduledController,
    env: CloudflareBindings,
    ctx: ExecutionContext,
  ) => scheduler.handleScheduled(controller, env, ctx),
  queue: (
    batch: MessageBatch,
    env: CloudflareBindings,
    ctx: ExecutionContext,
  ) => queueWorker.handleQueue(batch, env, ctx),
};

export { AIOrchestratorDO, WebSocketServiceDO } from "@buildee/framework/cloudflare";
