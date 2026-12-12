import { defineConfig } from "drizzle-kit";

// Cloudflare D1 (SQLite). `npx drizzle-kit generate` writes migrations to drizzle/ (commit them);
// `builduo dev` applies them to the local database, `builduo self-host` to the deployed one.
export default defineConfig({
  out: "./drizzle",
  schema: "./src/db/schema.ts",
  dialect: "sqlite",
});
