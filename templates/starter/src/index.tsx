/**
 * Worker Entry Point
 *
 * This file is pure runtime plumbing — it reads app.config.ts and wires
 * everything up via the framework's AppBuilder. You should rarely need
 * to edit this file directly.
 *
 * To change application behaviour, edit src/app.config.ts instead.
 */

import { AppBuilder } from "@buildee/framework";
import { renderer } from "./renderer";
import appConfig from "./app.config.js";
import { createAuth, getEnabledProviders } from "./lib/auth.js";
import { decryptPassword } from "./lib/crypto.js";
import { LoginPage } from "./pages/login.js";
import { SignupPage } from "./pages/signup.js";
import { DrizzlePermissionResolver } from "./modules/rbac/resolver.js";
import type { DrizzleClient, ResolvedPermission } from "@buildee/framework";

// ── Permission Resolver ─────────────────────────────────────────────

const permissionResolver = {
  async resolvePermissions(userId: string, db?: DrizzleClient) {
    if (!db) return [];
    const resolver = new DrizzlePermissionResolver(db);
    return resolver.resolvePermissions(userId);
  },
  async resolvePermissionsWithScope(userId: string, db?: DrizzleClient): Promise<ResolvedPermission[]> {
    if (!db) return [];
    const resolver = new DrizzlePermissionResolver(db);
    return resolver.resolvePermissionsWithScope(userId);
  },
};

// ── Build the App ───────────────────────────────────────────────────

const { app, scheduled, queue } = new AppBuilder().build({
  name: appConfig.name,
  modules: appConfig.modules,
  features: appConfig.features,

  // Auth factory — creates a better-auth instance from env bindings
  createAuth: (env) => {
    const auth = createAuth(env);
    return {
      handler: (request: Request) => auth.handler(request),
      api: { getSession: (ctx: { headers: Headers }) => auth.api.getSession(ctx) as any },
    };
  },

  // Client-side password encryption support
  decryptPassword,

  // RBAC permission resolver — only wired when RBAC is enabled.
  // When omitted, the framework disables RBAC middleware and routes that
  // declare a `permission` fall back to auth-only.
  permissionResolver: appConfig.features.rbac ? permissionResolver : undefined,

  // Renderer + auth pages
  renderer: renderer,
  pages: {
    login: (c) => {
      const enabledProviders = getEnabledProviders(c.env as unknown as Record<string, unknown>);
      return c.render(<LoginPage enabledProviders={enabledProviders} />);
    },
    signup: (c) => {
      const enabledProviders = getEnabledProviders(c.env as unknown as Record<string, unknown>);
      return c.render(<SignupPage enabledProviders={enabledProviders} />);
    },
  },
});

// ── Landing Page ────────────────────────────────────────────────────

app.get("/", (c) => c.render(<h1>Hello!</h1>));

// ── Worker Exports ──────────────────────────────────────────────────

export default {
  fetch: app.fetch,
  scheduled,
  queue,
};
