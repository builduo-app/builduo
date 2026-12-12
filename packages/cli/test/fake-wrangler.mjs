// Stands in for wrangler in the CLI tests.
//   deploy --dry-run --outdir <dir>   writes a one-module bundle (builduo deploy's build check)
// With FAKE_WRANGLER_STATE (a JSON file outside the project) it also plays a Cloudflare account
// for builduo self-host and builduo issuer: every command is logged, secrets are kept per worker,
// deploys print a URL (FAKE_WRANGLER_URLS maps worker names to URLs), d1 create prints an id and
// d1 execute answers FAKE_WRANGLER_D1_RESULTS, hyperdrive create keeps the config by name.
import fs from "node:fs";
import path from "node:path";
import { parse } from "jsonc-parser";

const args = process.argv.slice(2);
if (process.env.FAKE_WRANGLER_FAIL) {
  console.error("✘ [ERROR] Could not resolve \"./missing.js\"");
  process.exit(1);
}
if (args[0] === "deploy" && args.includes("--dry-run")) {
  const outdir = args[args.indexOf("--outdir") + 1];
  fs.mkdirSync(outdir, { recursive: true });
  fs.writeFileSync(path.join(outdir, "index.js"), "export default { fetch() { return new Response('ok') } }");
  fs.writeFileSync(path.join(outdir, "index.js.map"), "{}");
  process.exit(0);
}

const statePath = process.env.FAKE_WRANGLER_STATE;
const state = statePath && fs.existsSync(statePath) ? JSON.parse(fs.readFileSync(statePath, "utf8")) : { log: [], secrets: {} };
const save = () => statePath && fs.writeFileSync(statePath, JSON.stringify(state, null, 2));
const configArg = args.includes("-c") ? args[args.indexOf("-c") + 1] : null;
const configFile = configArg ?? ["wrangler.jsonc", "wrangler.json"].find((f) => fs.existsSync(f));
const config = configFile && fs.existsSync(configFile) ? parse(fs.readFileSync(configFile, "utf8")) : {};
const worker = config.name ?? "unknown";
const stdin = () => {
  try {
    return fs.readFileSync(0, "utf8");
  } catch {
    return "";
  }
};

const entry = { args: args.filter((a, i) => a !== "-c" && args[i - 1] !== "-c"), worker };
state.log.push(entry);
const [cmd, sub] = args;

if (cmd === "deploy") {
  const urls = JSON.parse(process.env.FAKE_WRANGLER_URLS ?? "{}");
  // What was deployed, so tests can see the config each deploy used
  entry.main = config.main;
  entry.vars = config.vars ?? {};
  console.log(`Uploaded ${worker}\nDeployed ${worker} triggers\n  ${urls[worker] ?? `https://${worker}.acct.workers.dev`}\nCurrent Version ID: v-1`);
} else if (cmd === "d1" && sub === "create") {
  console.log(`✅ Successfully created DB '${args[2]}'\n{\n  "d1_databases": [\n    {\n      "binding": "DB",\n      "database_name": "${args[2]}",\n      "database_id": "db-${args[2]}"\n    }\n  ]\n}`);
} else if (cmd === "hyperdrive" && sub === "create") {
  // The connection string is recorded by name only: tests check where it went, not its value
  state.hyperdrive = { ...(state.hyperdrive ?? {}), [args[2]]: { id: `${"ab".repeat(16)}`, connectionString: (args.find((a) => a.startsWith("--connection-string=")) ?? "").slice(20) } };
  entry.args = entry.args.map((a) => (a.startsWith("--connection-string=") ? "--connection-string=…" : a));
  console.log(`🚧 Creating '${args[2]}'\n✅ Created new Hyperdrive PostgreSQL config: ${"ab".repeat(16)}`);
} else if (cmd === "hyperdrive" && sub === "get") {
  const found = Object.values(state.hyperdrive ?? {}).find((h) => h.id === args[2]);
  if (!found) {
    console.error("✘ [ERROR] not found");
    save();
    process.exit(1);
  }
  console.log(JSON.stringify({ id: found.id }));
} else if (cmd === "d1" && sub === "info") {
  const created = state.log.some((e) => e.args[0] === "d1" && e.args[1] === "create" && e.args[2] === args[2]);
  if (!created) {
    console.error(`✘ [ERROR] Couldn't find DB with name '${args[2]}'`);
    save();
    process.exit(1);
  }
  console.log(JSON.stringify({ uuid: `db-${args[2]}`, name: args[2] }));
} else if (cmd === "d1" && sub === "migrations") {
  console.log("Migrations applied");
} else if (cmd === "d1" && sub === "execute") {
  entry.sql = args[args.indexOf("--command") + 1];
  console.log(process.env.FAKE_WRANGLER_D1_RESULTS ?? JSON.stringify([{ results: [], success: true }]));
} else if (cmd === "secret" && sub === "list") {
  console.log(JSON.stringify(Object.keys(state.secrets[worker] ?? {}).map((name) => ({ name, type: "secret_text" }))));
} else if (cmd === "secret" && sub === "put") {
  state.secrets[worker] = { ...(state.secrets[worker] ?? {}), [args[2]]: stdin() };
  console.log(`✨ Success! Uploaded secret ${args[2]}`);
} else {
  console.error(`fake wrangler: unsupported ${args.join(" ")}`);
  save();
  process.exit(1);
}
save();
