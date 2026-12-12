// Stands in for drizzle-kit in the self-host tests: logs each call (and whether DATABASE_URL was in
// its environment) to the fake account (FAKE_WRANGLER_STATE); `generate` writes a first migration.
import fs from "node:fs";
import path from "node:path";

const args = process.argv.slice(2);
const statePath = process.env.FAKE_WRANGLER_STATE;
const state = fs.existsSync(statePath) ? JSON.parse(fs.readFileSync(statePath, "utf8")) : { log: [], secrets: {} };
state.log.push({ worker: "drizzle-kit", args, databaseUrl: process.env.DATABASE_URL ?? null });
fs.writeFileSync(statePath, JSON.stringify(state, null, 2));
if (args[0] === "generate") {
  fs.mkdirSync("drizzle/meta", { recursive: true });
  fs.writeFileSync("drizzle/0000_first.sql", "CREATE TABLE invoices (id uuid PRIMARY KEY);\n");
  fs.writeFileSync("drizzle/meta/_journal.json", JSON.stringify({ entries: [{ idx: 0, tag: "0000_first" }] }));
}
console.log(`drizzle-kit ${args.join(" ")}: done`);
