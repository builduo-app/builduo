/**
 * create-buildee-app run as a process in a temp directory (plan 3.2): the project it writes is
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
const BIN = path.join(here, "..", "bin", "create-buildee-app.mjs");
const V2 = path.resolve(here, "..", "..", "..");
const REPO = path.resolve(V2, "..");
const TSC = path.join(V2, "packages", "framework", "node_modules", ".bin", "tsc");

function create(args, cwd) {
  return spawnSync(process.execPath, [BIN, ...args], { cwd, encoding: "utf8", env: { ...process.env, npm_config_user_agent: "" } });
}

test("creates a named invoice-tracker project that type-checks", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "create-buildee-"));
  const res = create(["My Invoices", "--no-install"], tmp);
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /Created my-invoices/);
  assert.match(res.stdout, /npx buildee dev/);
  assert.match(res.stdout, /npm install/);

  const dir = path.join(tmp, "My Invoices");
  for (const f of [".gitignore", ".dev.vars.example", "AGENTS.md", "CLAUDE.md", "src/tools.ts", "src/db/schema.ts", "wrangler.jsonc"]) {
    assert.ok(fs.existsSync(path.join(dir, f)), f);
  }
  assert.ok(!fs.existsSync(path.join(dir, "gitignore")));
  const pkg = JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8"));
  assert.equal(pkg.name, "my-invoices");
  assert.match(pkg.dependencies["@buildee/framework"], /^\^0\./, "a semver range, not a workspace link");
  assert.match(fs.readFileSync(path.join(dir, "wrangler.jsonc"), "utf8"), /"name": "my-invoices"/);
  assert.match(fs.readFileSync(path.join(dir, "src/app.config.ts"), "utf8"), /name: "my-invoices"/);

  // Type-check against the workspace's dependencies (the packed-install check is in the publish test)
  fs.symlinkSync(path.join(V2, "node_modules"), path.join(dir, "node_modules"));
  const tsc = spawnSync(TSC, ["--noEmit", "-p", dir], { encoding: "utf8" });
  assert.equal(tsc.status, 0, tsc.stdout + tsc.stderr);
  fs.rmSync(tmp, { recursive: true, force: true });
});

test("refuses a non-empty directory and an unknown template", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "create-buildee-"));
  fs.mkdirSync(path.join(tmp, "taken"));
  fs.writeFileSync(path.join(tmp, "taken", "x"), "");
  const taken = create(["taken", "--no-install"], tmp);
  assert.equal(taken.status, 1);
  assert.match(taken.stderr, /isn't empty/);
  const unknown = create(["new", "--template", "crm", "--no-install"], tmp);
  assert.equal(unknown.status, 1);
  assert.match(unknown.stderr, /Unknown template "crm". Available: invoice-tracker/);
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
