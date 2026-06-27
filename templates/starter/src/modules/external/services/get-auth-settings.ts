import { z } from "zod";
import { defineService } from "@buildee/framework";
import { getEnabledProviders } from "../../../lib/auth.js";

export const getAuthSettings = defineService({
  inputSchema: z.object({}),
  outputSchema: z.object({
    socialProviders: z.object({
      google: z.object({
        enabled: z.boolean(),
        configured: z.boolean(),
      }),
      github: z.object({
        enabled: z.boolean(),
        configured: z.boolean(),
      }),
    }),
  }),
  exposure: {
    api: {
      path: "/api/external/auth/settings",
      method: "GET",
      description: "Get current auth/social sign-on settings",
      tags: ["external-auth"],
      auth: false,
    },
  },
  handler: async (ctx) => {
    const env = ctx.env as unknown as Record<string, unknown>;
    const enabled = getEnabledProviders(env);

    return {
      socialProviders: {
        google: {
          enabled: enabled.google,
          configured: !!(env as any).GOOGLE_CLIENT_ID && !!(env as any).GOOGLE_CLIENT_SECRET,
        },
        github: {
          enabled: enabled.github,
          configured: !!(env as any).GITHUB_CLIENT_ID && !!(env as any).GITHUB_CLIENT_SECRET,
        },
      },
    };
  },
});
