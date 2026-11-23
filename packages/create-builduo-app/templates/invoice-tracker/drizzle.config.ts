import { config } from "dotenv";
import { defineConfig } from "drizzle-kit";

// DATABASE_URL from .env (Builduo's deploy) or .dev.vars (local)
config();
config({ path: ".dev.vars" });

export default defineConfig({
  out: "./drizzle",
  schema: "./src/db/schema.ts",
  dialect: "postgresql",
  dbCredentials: { url: process.env.DATABASE_URL! },
});
