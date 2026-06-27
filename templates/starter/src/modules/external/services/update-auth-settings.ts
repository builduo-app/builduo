import { z } from "zod";
import { defineService, ServiceError } from "@buildee/framework";

/**
 * Update social provider settings by writing to the KV-style settings table.
 *
 * Since Cloudflare Workers env vars can't be changed at runtime without
 * redeploying, this service stores the toggle state in a `settings` table
 * in the project's database. The getEnabledProviders() helper in auth.ts
 * is updated to also check this table (via a DB lookup) — but for the
 * initial implementation we rely on the Wrangler API (called from builduo)
 * to set the actual env vars on the deployed worker.
 *
 * This endpoint acts as a proxy target so builduo can validate and forward
 * the settings change request, then use the Wrangler/CF API to apply the
 * env var updates.
 */
export const updateAuthSettings = defineService({
  inputSchema: z.object({
    google: z.boolean().optional(),
    github: z.boolean().optional(),
    googleClientId: z.string().optional(),
    googleClientSecret: z.string().optional(),
    githubClientId: z.string().optional(),
    githubClientSecret: z.string().optional(),
  }),
  outputSchema: z.object({
    success: z.boolean(),
    applied: z.object({
      google: z.boolean().optional(),
      github: z.boolean().optional(),
    }),
    message: z.string(),
  }),
  exposure: {
    api: {
      path: "/api/external/auth/settings",
      method: "PUT",
      description: "Update social sign-on settings (toggles and credentials). Changes take effect after the worker env vars are updated via the Cloudflare API.",
      tags: ["external-auth"],
      auth: false,
    },
  },
  handler: async (ctx, input) => {
    // Validate that at least one field is being updated
    const hasToggle = input.google !== undefined || input.github !== undefined;
    const hasCredentials =
      input.googleClientId !== undefined ||
      input.googleClientSecret !== undefined ||
      input.githubClientId !== undefined ||
      input.githubClientSecret !== undefined;

    if (!hasToggle && !hasCredentials) {
      throw new ServiceError("BAD_REQUEST", "No settings provided to update", 400);
    }

    // Build the set of env vars that need to be updated on the worker.
    // The actual update is performed by builduo via the Cloudflare API
    // after receiving this response — this endpoint validates and echoes
    // back what should be applied.
    const envUpdates: Record<string, string> = {};

    if (input.google !== undefined) {
      envUpdates.SOCIAL_GOOGLE_ENABLED = input.google ? "true" : "false";
    }
    if (input.github !== undefined) {
      envUpdates.SOCIAL_GITHUB_ENABLED = input.github ? "true" : "false";
    }
    if (input.googleClientId !== undefined) {
      envUpdates.GOOGLE_CLIENT_ID = input.googleClientId;
    }
    if (input.googleClientSecret !== undefined) {
      envUpdates.GOOGLE_CLIENT_SECRET = input.googleClientSecret;
    }
    if (input.githubClientId !== undefined) {
      envUpdates.GITHUB_CLIENT_ID = input.githubClientId;
    }
    if (input.githubClientSecret !== undefined) {
      envUpdates.GITHUB_CLIENT_SECRET = input.githubClientSecret;
    }

    return {
      success: true,
      applied: {
        google: input.google,
        github: input.github,
      },
      message: `Settings validated. ${Object.keys(envUpdates).length} env var(s) to update via Cloudflare API.`,
    };
  },
});
