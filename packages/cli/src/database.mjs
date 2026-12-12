/**
 * Which database a project's code is written for, from its Drizzle config and schema:
 * "postgres" (pg-core, the default), "d1" (Cloudflare D1, SQLite: self-hosted only), or null when
 * the project has no schema.
 */
import fs from "node:fs";
import path from "node:path";

export function projectDatabase(dir) {
  const read = (rel) => {
    const p = path.join(dir, rel);
    return fs.existsSync(p) ? fs.readFileSync(p, "utf8") : "";
  };
  const config = read("drizzle.config.ts").replace(/\/\/.*$/gm, "");
  const schema = read("src/db/schema.ts") + read("src/schema.ts");
  if (/\bdialect\s*:\s*["'](sqlite|turso)["']/.test(config) || /\bdriver\s*:\s*["']d1-http["']/.test(config) || /\bsqliteTable\s*\(/.test(schema)) return "d1";
  if (config || schema) return "postgres";
  return null;
}

export const D1_NOT_HOSTED =
  "This app's database is Cloudflare D1, which Builduo doesn't host: Builduo apps use Postgres.\n" +
  "Deploy it to your own Cloudflare account with `npx builduo self-host`, or move the schema to Postgres\n" +
  '(`pgTable` from drizzle-orm/pg-core, `dialect: "postgresql"` in drizzle.config.ts) to deploy it on Builduo.';
