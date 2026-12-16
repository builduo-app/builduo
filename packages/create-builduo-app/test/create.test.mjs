/**
 * create-builduo-app run as a process in a temp directory (plan 3.2): the project it writes is
 * named after the directory, has its dotfiles and guide, and type-checks against the framework.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const BIN = path.join(here, "..", "bin", "create-builduo-app.mjs");
const V2 = path.resolve(here, "..", "..", "..");
const REPO = path.resolve(V2, "..");
const TSC = path.join(V2, "packages", "framework", "node_modules", ".bin", "tsc");

function create(args, cwd) {
  return spawnSync(process.execPath, [BIN, ...args], { cwd, encoding: "utf8", env: { ...process.env, npm_config_user_agent: "" } });
}

test("creates a named invoice-tracker project that type-checks", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "create-builduo-"));
  const res = create(["My Invoices", "--no-install"], tmp);
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /Created my-invoices/);
  assert.match(res.stdout, /npx builduo dev/);
  assert.match(res.stdout, /npm install/);

  const dir = path.join(tmp, "My Invoices");
  for (const f of [".gitignore", ".dev.vars.example", "AGENTS.md", "CLAUDE.md", "src/tools.ts", "src/db/schema.ts", "wrangler.jsonc"]) {
    assert.ok(fs.existsSync(path.join(dir, f)), f);
  }
  assert.ok(!fs.existsSync(path.join(dir, "gitignore")));
  const pkg = JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8"));
  assert.equal(pkg.name, "my-invoices");
  assert.match(pkg.dependencies["@builduo/framework"], /^\^0\./, "a semver range, not a workspace link");
  assert.equal(pkg.scripts.deploy, "builduo deploy");
  assert.match(fs.readFileSync(path.join(dir, "wrangler.jsonc"), "utf8"), /"name": "my-invoices"/);
  assert.match(fs.readFileSync(path.join(dir, "src/app.config.ts"), "utf8"), /name: "my-invoices"/);
  // Pages: a home page route, and public/ served as the pages' static files
  assert.match(fs.readFileSync(path.join(dir, "src", "pages.tsx"), "utf8"), /page\(\{\s*path: "\/"/);
  assert.ok(fs.existsSync(path.join(dir, "public", "style.css")));
  assert.match(fs.readFileSync(path.join(dir, "wrangler.jsonc"), "utf8"), /"assets": \{ "directory": "\.\/public"/);

  // Type-check against the workspace's dependencies (the packed-install check is in the publish test)
  fs.symlinkSync(path.join(V2, "node_modules"), path.join(dir, "node_modules"));
  const tsc = spawnSync(TSC, ["--noEmit", "-p", dir], { encoding: "utf8" });
  assert.equal(tsc.status, 0, tsc.stdout + tsc.stderr);
  fs.rmSync(tmp, { recursive: true, force: true });
});

test("--database d1: a SQLite schema on D1 that type-checks, with its first migration in step with the schema", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "create-builduo-"));
  const res = create(["edge-invoices", "--database", "d1", "--no-install"], tmp);
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /database: d1/);
  assert.match(res.stdout, /builduo self-host/);
  assert.doesNotMatch(res.stdout, /builduo deploy/);

  const dir = path.join(tmp, "edge-invoices");
  const read = (f) => fs.readFileSync(path.join(dir, f), "utf8");
  assert.match(read("src/db/schema.ts"), /sqliteTable/);
  assert.match(read("src/db/schema.ts"), /interface Register \{\s*database: "d1"/);
  assert.match(read("drizzle.config.ts"), /dialect: "sqlite"/);
  assert.match(read("wrangler.jsonc"), /"binding": "DB", "database_name": "edge-invoices", "database_id": "local"/);
  assert.doesNotMatch(read(".gitignore"), /^drizzle\/$/m, "D1 migrations are committed");
  assert.ok(fs.existsSync(path.join(dir, "drizzle", "0000_init.sql")));
  const pkg = JSON.parse(read("package.json"));
  assert.equal(pkg.name, "edge-invoices");
  for (const dep of ["postgres", "@builduo/node", "dotenv"]) assert.equal(pkg.dependencies[dep] ?? pkg.devDependencies[dep], undefined, dep);
  assert.equal(pkg.scripts["db:generate"], "drizzle-kit generate");
  assert.equal(pkg.scripts["db:push"], undefined);
  assert.equal(pkg.scripts.deploy, "builduo self-host", "Builduo doesn't host D1 apps");

  fs.symlinkSync(path.join(V2, "node_modules"), path.join(dir, "node_modules"));
  const tsc = spawnSync(TSC, ["--noEmit", "-p", dir], { encoding: "utf8" });
  assert.equal(tsc.status, 0, tsc.stdout + tsc.stderr);
  // ctx.vectors needs Postgres: in an app on D1 it's a type error
  fs.writeFileSync(path.join(dir, "src", "vectors.ts"), 'import type { ServiceContext } from "@builduo/framework";\nexport const q = (ctx: ServiceContext) => ctx.vectors.query([1]);\n');
  const vectors = spawnSync(TSC, ["--noEmit", "-p", dir], { encoding: "utf8" });
  assert.match(vectors.stdout, /Property 'query' does not exist on type 'VectorsUnavailable'/);
  fs.rmSync(path.join(dir, "src", "vectors.ts"));
  // The shipped migration matches the schema: generate finds nothing to write
  const generate = spawnSync(path.join(V2, "node_modules", ".bin", "drizzle-kit"), ["generate"], { cwd: dir, encoding: "utf8" });
  assert.equal(generate.status, 0, generate.stdout + generate.stderr);
  assert.match(generate.stdout, /No schema changes/);
  fs.rmSync(tmp, { recursive: true, force: true });
});

test("refuses a non-empty directory and an unknown template", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "create-builduo-"));
  fs.mkdirSync(path.join(tmp, "taken"));
  fs.writeFileSync(path.join(tmp, "taken", "x"), "");
  const taken = create(["taken", "--no-install"], tmp);
  assert.equal(taken.status, 1);
  assert.match(taken.stderr, /isn't empty/);
  const unknown = create(["new", "--template", "crm", "--no-install"], tmp);
  assert.equal(unknown.status, 1);
  assert.match(unknown.stderr, /Unknown template "crm". Available: invoice-tracker/);
  const db = create(["new", "--database", "mysql", "--no-install"], tmp);
  assert.equal(db.status, 1);
  assert.match(db.stderr, /--database must be postgres or d1/);
  fs.rmSync(tmp, { recursive: true, force: true });
});

test("the template's AGENTS.md is the project guide Builduo serves", () => {
  const template = fs.readFileSync(path.join(here, "..", "templates", "invoice-tracker", "AGENTS.md"), "utf8");
  // The monorepo has the starter and Builduo's stub; the public repo has the starter as templates/starter
  const guides = [
    path.join(REPO, "boilerplate", "AGENTS.md"),
    path.join(REPO, "builduo", "stub", "boilerplate", "AGENTS.md"),
    path.join(V2, "templates", "starter", "AGENTS.md"),
  ].filter((f) => fs.existsSync(f));
  assert.ok(guides.length > 0, "no starter AGENTS.md found");
  for (const f of guides) assert.equal(template, fs.readFileSync(f, "utf8"), f);
});

test("the template and guide use ctx building blocks, never raw Cloudflare bindings (D34)", () => {
  const files = [
    path.join(here, "..", "templates", "invoice-tracker", "AGENTS.md"),
    path.join(here, "..", "templates", "invoice-tracker", "src", "tools.ts"),
  ];
  for (const f of files) {
    const text = fs.readFileSync(f, "utf8");
    assert.doesNotMatch(text, /env\.(R2_BUCKET|AI|TASK_QUEUE)\b|ctx\.(r2|env)\b/, f);
    // The guide names process.env only to forbid it
    if (f.endsWith(".ts")) assert.doesNotMatch(text, /process\.env/, f);
  }
});
