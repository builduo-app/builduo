import { betterAuth } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { bearer } from "better-auth/plugins";
import { drizzle } from "drizzle-orm/postgres-js";
import * as authSchema from "../db/auth-schema.js";

/**
 * Create a better-auth instance bound to the current request's env.
 *
 * On Cloudflare Workers the env bindings are only available inside
 * the fetch handler, so we build the auth instance per-request.
 */
export function createAuth(env: CloudflareBindings) {
  const db = drizzle(env.DATABASE_URL);

  return betterAuth({
    database: drizzleAdapter(db, { provider: "pg", schema: authSchema }),
    baseURL: env.BASE_URL,
    secret: env.BETTER_AUTH_SECRET,
    basePath: "/api/auth",
    socialProviders: {
      google: {
        clientId: env.GOOGLE_CLIENT_ID,
        clientSecret: env.GOOGLE_CLIENT_SECRET,
      },
      github: {
        clientId: env.GITHUB_CLIENT_ID,
        clientSecret: env.GITHUB_CLIENT_SECRET,
      },
    },
    emailAndPassword: {
      enabled: true,
    },
    plugins: [bearer()],
    session: {
      cookieCache: {
        enabled: true,
        maxAge: 5 * 60, // 5 minutes
      },
    },
  });
}

export type Auth = ReturnType<typeof createAuth>;
