import { betterAuth } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { bearer } from "better-auth/plugins";
import { drizzle } from "drizzle-orm/postgres-js";
import * as authSchema from "../db/auth-schema.js";

/**
 * Generate a UUIDv7 (time-ordered, random-filled).
 * Uses millisecond timestamp in the high 48 bits + crypto random for the rest.
 */
function uuidv7(): string {
  const now = Date.now();
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);

  // Timestamp (ms) in bits 0–47
  bytes[0] = (now / 2 ** 40) & 0xff;
  bytes[1] = (now / 2 ** 32) & 0xff;
  bytes[2] = (now / 2 ** 24) & 0xff;
  bytes[3] = (now / 2 ** 16) & 0xff;
  bytes[4] = (now / 2 ** 8) & 0xff;
  bytes[5] = now & 0xff;

  // Version 7
  bytes[6] = (bytes[6] & 0x0f) | 0x70;
  // Variant 10xx
  bytes[8] = (bytes[8] & 0x3f) | 0x80;

  const hex = [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** Check whether an env var is truthy ("true", "1", "yes") */
function isEnabled(value: unknown): boolean {
  if (!value) return false;
  return ["true", "1", "yes"].includes(String(value).toLowerCase().trim());
}

/** Returns which social providers are enabled for the current env. */
export function getEnabledProviders(env: Record<string, unknown>): { google: boolean; github: boolean } {
  const e = env as any;
  return {
    google: isEnabled(e.SOCIAL_GOOGLE_ENABLED) && !!e.GOOGLE_CLIENT_ID && !!e.GOOGLE_CLIENT_SECRET,
    github: isEnabled(e.SOCIAL_GITHUB_ENABLED) && !!e.GITHUB_CLIENT_ID && !!e.GITHUB_CLIENT_SECRET,
  };
}

/**
 * Create a better-auth instance bound to the current request's env.
 *
 * On Cloudflare Workers the env bindings are only available inside
 * the fetch handler, so we build the auth instance per-request.
 *
 * Social providers are only registered when their corresponding
 * SOCIAL_<PROVIDER>_ENABLED env var is set to a truthy value AND
 * the required credentials are present.
 */
export function createAuth(env: CloudflareBindings) {
  const db = drizzle(env.DATABASE_URL);
  const e = env as any;
  const enabled = getEnabledProviders(e);

  // Build social providers object conditionally
  const socialProviders: Record<string, any> = {};
  if (enabled.google) {
    socialProviders.google = {
      clientId: e.GOOGLE_CLIENT_ID,
      clientSecret: e.GOOGLE_CLIENT_SECRET,
    };
  }
  if (enabled.github) {
    socialProviders.github = {
      clientId: e.GITHUB_CLIENT_ID,
      clientSecret: e.GITHUB_CLIENT_SECRET,
    };
  }

  return betterAuth({
    database: drizzleAdapter(db, { provider: "pg", schema: authSchema }),
    baseURL: e.BASE_URL,
    secret: e.BETTER_AUTH_SECRET,
    basePath: "/api/auth",
    socialProviders,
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
    advanced: {
      disableOriginCheck: e.NODE_ENV !== "production",
      database: {
        generateId: () => uuidv7(),
      },
    },
  });
}

export type Auth = ReturnType<typeof createAuth>;
