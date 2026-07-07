import { z } from "zod";
import { ServiceError, defineService } from "@buildee/framework";
import { createAuth } from "../../../lib/auth.js";

export const createUser = defineService({
  inputSchema: z.object({
    email: z.string().email().max(255),
    name: z.string().max(255).optional(),
    password: z.string().min(8).max(128),
  }),
  outputSchema: z.object({
    id: z.string(),
    email: z.string(),
    name: z.string().nullable(),
    createdAt: z.string().datetime(),
    updatedAt: z.string().datetime(),
  }),
  exposure: {
    api: {
      path: "/api/external/users",
      method: "POST",
      description: "Create a new user via better-auth sign up",
      tags: ["external-users"],
      auth: false,
    },
  },
  handler: async (ctx, input) => {
    const auth = createAuth(ctx.env as unknown as CloudflareBindings);

    const result = await auth.api.signUpEmail({
      body: {
        email: input.email,
        password: input.password,
        name: input.name ?? "",
      },
    });

    if (!result?.user) {
      throw new ServiceError("CONFLICT", "Email already exists", 409);
    }

    const user = result.user;

    return {
      id: user.id,
      email: user.email,
      name: user.name ?? null,
      createdAt: user.createdAt instanceof Date ? user.createdAt.toISOString() : String(user.createdAt),
      updatedAt: user.updatedAt instanceof Date ? user.updatedAt.toISOString() : String(user.updatedAt),
    };
  },
});
