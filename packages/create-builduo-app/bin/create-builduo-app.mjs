#!/usr/bin/env node
/**
 * npm create builduo-app [directory] [--template invoice-tracker] [--no-install]
 *
 * Copies a template, names the project after the directory, installs dependencies and prints the
 * next steps. No dependencies of its own, so `npm create` starts fast.
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline/promises";
import { fileURLToPath } from "node:url";

const TEMPLATES_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "templates");
/** Files laid over a template for another database: overlays/<database>/<template>/. */
const OVERLAYS_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "overlays");
const DATABASES = ["postgres", "d1"];
/** package.json changes for an app on D1: no Postgres driver, no Node runtime for its tests. */
const D1_PACKAGE = {
  drop: ["postgres", "@builduo/node", "dotenv"],
  // Builduo hosts Postgres apps only, so a D1 app deploys to your own Cloudflare account
  scripts: { "db:push": undefined, "db:generate": "drizzle-kit generate", deploy: "builduo self-host" },
};
const DEFAULT_TEMPLATE = "invoice-tracker";
/** npm drops dotfiles like .gitignore from packages, so templates store them without the dot. */
const RENAMES = { gitignore: ".gitignore", "dev.vars.example": ".dev.vars.example" };
/** Files where the template's name is replaced by the project's. */
const NAMED_FILES = ["package.json", "wrangler.jsonc", "src/app.config.ts"];

function usage() {
  return `Usage: npm create builduo-app@latest [directory] -- [options]

Options:
  --template <name>   Template to start from (${listTemplates().join(", ")})
  --database <postgres|d1>  The app's database (default postgres). d1: Cloudflare D1 (SQLite),
                      for self-hosting only: no ctx.vectors, and Builduo doesn't host it
  --no-install        Don't install dependencies
  --pm <npm|pnpm|yarn|bun>  Package manager (default: the one running this command)
  -h, --help          Show this help`;
}

function listTemplates() {
  return fs.readdirSync(TEMPLATES_DIR, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name);
}

function parseArgs(argv) {
  const opts = { dir: undefined, template: DEFAULT_TEMPLATE, database: "postgres", install: true, pm: undefined, help: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "-h" || a === "--help") opts.help = true;
    else if (a === "--no-install") opts.install = false;
    else if (a === "--template" || a === "-t") opts.template = argv[++i];
    else if (a.startsWith("--template=")) opts.template = a.slice("--template=".length);
    else if (a === "--database") opts.database = argv[++i];
    else if (a.startsWith("--database=")) opts.database = a.slice("--database=".length);
    else if (a === "--pm") opts.pm = argv[++i];
    else if (a.startsWith("--pm=")) opts.pm = a.slice("--pm=".length);
    else if (a.startsWith("-")) throw new Error(`Unknown option ${a}\n\n${usage()}`);
    else if (!opts.dir) opts.dir = a;
    else throw new Error(`Unexpected argument ${a}\n\n${usage()}`);
  }
  return opts;
}

/** A valid npm package / worker name from a directory name. */
function projectName(dir) {
  const name = path
    .basename(path.resolve(dir))
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 50);
  return name || "builduo-app";
}

function detectPackageManager() {
  const agent = process.env.npm_config_user_agent ?? "";
  for (const pm of ["pnpm", "yarn", "bun"]) if (agent.startsWith(pm)) return pm;
  return "npm";
}

function copyTemplate(from, to) {
  for (const entry of fs.readdirSync(from, { withFileTypes: true })) {
    if (entry.name === "node_modules") continue;
    const target = path.join(to, RENAMES[entry.name] ?? entry.name);
    if (entry.isDirectory()) {
      fs.mkdirSync(target, { recursive: true });
      copyTemplate(path.join(from, entry.name), target);
    } else {
      fs.copyFileSync(path.join(from, entry.name), target);
    }
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    console.log(usage());
    return 0;
  }

  if (!opts.dir) {
    if (process.stdin.isTTY) {
      const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
      opts.dir = (await rl.question("Project directory (my-tools): ")).trim() || "my-tools";
      rl.close();
    } else {
      opts.dir = "my-tools";
    }
  }

  const templateDir = path.join(TEMPLATES_DIR, opts.template ?? "");
  if (!opts.template || !fs.existsSync(templateDir)) {
    throw new Error(`Unknown template "${opts.template}". Available: ${listTemplates().join(", ")}`);
  }

  if (!DATABASES.includes(opts.database)) throw new Error(`--database must be ${DATABASES.join(" or ")}`);
  const overlay = opts.database === "postgres" ? null : path.join(OVERLAYS_DIR, opts.database, opts.template);
  if (overlay && !fs.existsSync(overlay)) throw new Error(`The ${opts.template} template has no ${opts.database} version.`);

  const target = path.resolve(opts.dir);
  if (fs.existsSync(target) && fs.readdirSync(target).length > 0) {
    throw new Error(`${opts.dir} already exists and isn't empty. Pick another directory.`);
  }
  fs.mkdirSync(target, { recursive: true });
  copyTemplate(templateDir, target);
  if (overlay) {
    copyTemplate(overlay, target);
    const pkgPath = path.join(target, "package.json");
    const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
    for (const dep of D1_PACKAGE.drop) {
      delete pkg.dependencies?.[dep];
      delete pkg.devDependencies?.[dep];
    }
    for (const [k, v] of Object.entries(D1_PACKAGE.scripts)) {
      if (v === undefined) delete pkg.scripts[k];
      else pkg.scripts[k] = v;
    }
    fs.writeFileSync(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`);
  }

  const name = projectName(target);
  for (const file of NAMED_FILES) {
    const abs = path.join(target, file);
    if (!fs.existsSync(abs)) continue;
    fs.writeFileSync(abs, fs.readFileSync(abs, "utf8").replaceAll(opts.template, name));
  }

  console.log(`\nCreated ${name} in ${target} (template: ${opts.template}${overlay ? `, database: ${opts.database}` : ""})`);

  const pm = opts.pm ?? detectPackageManager();
  if (opts.install) {
    console.log(`\nInstalling dependencies with ${pm}…`);
    const result = spawnSync(pm, ["install"], { cwd: target, stdio: "inherit", shell: process.platform === "win32" });
    if (result.status !== 0) {
      console.error(`\n${pm} install failed. Fix the error above, then run it again in ${opts.dir}.`);
      return 1;
    }
  }

  const run = pm === "npm" ? "npx" : pm === "bun" ? "bunx" : pm;
  const rel = path.relative(process.cwd(), target) || ".";
  console.log(`
Next steps:
  cd ${rel}${opts.install ? "" : `\n  ${pm} install`}
  ${run} builduo dev       # run it locally with a test user and call a tool
${
  overlay
    ? `  ${run} builduo self-host # deploy it to your Cloudflare account (apps on D1 aren't hosted on Builduo)`
    : `  ${run} builduo login     # sign in to Builduo (once)
  ${run} builduo deploy    # host it and get an "Add to Claude" link`
}

Your tools are in src/tools.ts. Coding agents read AGENTS.md.`);
  return 0;
}

main().then(
  (code) => process.exit(code),
  (err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  },
);
