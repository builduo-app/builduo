import { createAuthClient } from "better-auth/client";

/**
 * Client-side auth helper.
 * Uses the same basePath as the server ("/api/auth").
 */
export const authClient = createAuthClient({
  basePath: "/api/auth",
});
