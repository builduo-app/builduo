/**
 * builduo deploy as a process against the fake Builduo: first deploy picks the slug and creates
 * the project, the upload carries the project files and the bundle (never env files or
 * node_modules), progress is printed, and the end prints the URL and the "Add to" details.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { startFakeBuilduo } from "./fake-builduo.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const BIN = path.join(here, "..", "bin", "builduo.mjs");

function run(args, { cwd, env, input } = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [BIN, ...args], { cwd, env: { ...process.env, ...env }, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.stdin.end(input ?? "");
    child.on("exit", (code) => resolve({ code, stdout, stderr }));
  });
}

async function setup(state) {
  const fake = await startFakeBuilduo(state);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "builduo-home-"));
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "builduo-proj-"));
  fs.mkdirSync(path.join(home), { recursive: true });
  // Logged in already (login has its own tests)
  fs.writeFileSync(
    path.join(home, "credentials.json"),
    JSON.stringify({ current: fake.url, accounts: { [fake.url]: { clientId: "cli-client", accessToken: "at-1", refreshToken: "rt-1", expiresAt: Date.now() + 3600_000, email: "dev@example.com" } } }),
  );
  const files = {
    "package.json": JSON.stringify({ name: "invoices", dependencies: { "@builduo/framework": "^0.1.0" } }),
    "wrangler.jsonc": '{ "name": "invoices", "main": "src/index.ts" }',
    "src/tools.ts": "export default 1",
    ".dev.vars": "STRIPE_KEY=sk_live_secret",
    "node_modules/x/index.js": "dep",
    ".builduo/state": "x",
  };
  for (const [rel, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(cwd, rel)), { recursive: true });
    fs.writeFileSync(path.join(cwd, rel), text);
  }
  const env = { BUILDUO_CONFIG_DIR: home, BUILDUO_URL: fake.url, BUILDUO_WRANGLER: path.join(here, "fake-wrangler.mjs") };
  return { fake, home, cwd, env };
}

test("first deploy: picks the permanent slug, creates the project, uploads, prints the links", async () => {
  const ctx = await setup({ source: null });
  const res = await run(["deploy", "--yes", "--poll-ms", "10"], { cwd: ctx.cwd, env: ctx.env });
  assert.equal(res.code, 0, res.stderr);
  assert.match(res.stdout, /Its URL is permanent: it can't be renamed later/);
  assert.match(res.stdout, /https:\/\/invoices-k3f9\.builduo\.app/);
  assert.deepEqual(ctx.fake.data.created, { name: "invoices", slug: "invoices-k3f9", kind: "buildee" });

  const uploaded = ctx.fake.data.upload.tree.map((f) => f.path).sort();
  assert.deepEqual(uploaded, ["package.json", "src/tools.ts", "wrangler.jsonc"]);
  // The worker is built by Builduo from the checked files: no bundle is uploaded
  assert.equal(ctx.fake.data.upload.bundle, null);
  assert.match(res.stdout, /Checking that the worker builds/);
  assert.equal(ctx.fake.data.upload.baseRevisionId, null);

  assert.match(res.stdout, /Deploying/);
  assert.match(res.stdout, /Live: https:\/\/invoices-k3f9\.builduo\.app/);
  assert.match(res.stdout, /Add to Claude https:\/\/claude\.ai\/settings\/connectors/);
  assert.match(res.stdout, /claude mcp add --transport http invoices-k3f9/);
  const link = JSON.parse(fs.readFileSync(path.join(ctx.cwd, ".builduo/project.json"), "utf8"));
  assert.equal(link.revisionId, "rev-9");
  await ctx.fake.close();
});

test("--allow-breaking-api is sent with the upload, and not otherwise", async () => {
  const ctx = await setup({ source: null });
  let res = await run(["deploy", "--yes", "--poll-ms", "10"], { cwd: ctx.cwd, env: ctx.env });
  assert.equal(res.code, 0, res.stderr);
  assert.equal(ctx.fake.data.upload.allowBreakingApi, undefined);
  res = await run(["deploy", "--allow-breaking-api", "--poll-ms", "10"], { cwd: ctx.cwd, env: ctx.env });
  assert.equal(res.code, 0, res.stderr);
  assert.equal(ctx.fake.data.upload.allowBreakingApi, "true");
  const help = await run(["--help"], { cwd: ctx.cwd, env: ctx.env });
  assert.match(help.stdout, /--allow-breaking-api/);
  await ctx.fake.close();
});
test("without a terminal the first deploy needs --slug or --yes", async () => {
  const ctx = await setup({ source: null });
  const res = await run(["deploy"], { cwd: ctx.cwd, env: ctx.env });
  assert.equal(res.code, 1);
  assert.match(res.stderr, /builduo deploy --slug invoices-k3f9/);
  assert.equal(ctx.fake.data.created, undefined);
  await ctx.fake.close();
});

test("a deploy based on an old revision is refused with a pointer to pull", async () => {
  const ctx = await setup({ source: { revisionId: "rev-2", files: [] } });
  fs.mkdirSync(path.join(ctx.cwd, ".builduo"), { recursive: true });
  fs.writeFileSync(
    path.join(ctx.cwd, ".builduo/project.json"),
    JSON.stringify({ url: ctx.fake.url, projectId: "p1", revisionId: "rev-1", files: {} }),
  );
  const res = await run(["deploy", "--poll-ms", "10"], { cwd: ctx.cwd, env: ctx.env });
  assert.equal(res.code, 1);
  assert.match(res.stderr, /changed since your last pull.*builduo pull/);
  await ctx.fake.close();
});

test("a failed deploy prints what to fix; a broken build stops before uploading", async () => {
  const ctx = await setup({ source: { revisionId: "rev-1", files: [] }, deployOutcome: "failed" });
  fs.mkdirSync(path.join(ctx.cwd, ".builduo"), { recursive: true });
  fs.writeFileSync(path.join(ctx.cwd, ".builduo/project.json"), JSON.stringify({ url: ctx.fake.url, projectId: "p1", revisionId: "rev-1", files: {} }));
  const failed = await run(["deploy", "--poll-ms", "10"], { cwd: ctx.cwd, env: ctx.env });
  assert.equal(failed.code, 1);
  assert.match(failed.stderr, /Deploy failed: tool `list_overdue` failed typecheck/);
  assert.match(failed.stderr, /What to fix: Fix it in your code/);

  ctx.fake.data.upload = undefined;
  const broken = await run(["deploy", "--poll-ms", "10"], { cwd: ctx.cwd, env: { ...ctx.env, FAKE_WRANGLER_FAIL: "1" } });
  assert.equal(broken.code, 1);
  assert.match(broken.stderr, /Building the worker failed[\s\S]*Could not resolve/);
  assert.equal(ctx.fake.data.upload, undefined);
  await ctx.fake.close();
});

test("unmerged pull conflicts block a deploy", async () => {
  const ctx = await setup({ source: { revisionId: "rev-1", files: [] } });
  fs.writeFileSync(path.join(ctx.cwd, "src/tools.ts.remote"), "theirs");
  fs.mkdirSync(path.join(ctx.cwd, ".builduo"), { recursive: true });
  fs.writeFileSync(path.join(ctx.cwd, ".builduo/project.json"), JSON.stringify({ url: ctx.fake.url, projectId: "p1", revisionId: "rev-1", files: {} }));
  const res = await run(["deploy"], { cwd: ctx.cwd, env: ctx.env });
  assert.equal(res.code, 1);
  assert.match(res.stderr, /Finish merging first[\s\S]*src\/tools\.ts\.remote/);
  await ctx.fake.close();
});

test("an app on D1 is refused before anything is uploaded, with the way to self-host it", async () => {
  const ctx = await setup({ source: null });
  fs.writeFileSync(path.join(ctx.cwd, "drizzle.config.ts"), 'export default defineConfig({ out: "./drizzle", dialect: "sqlite" });\n');
  const res = await run(["deploy", "--yes", "--poll-ms", "10"], { cwd: ctx.cwd, env: ctx.env });
  assert.equal(res.code, 1);
  assert.match(res.stderr, /Cloudflare D1, which Builduo doesn't host/);
  assert.match(res.stderr, /builduo self-host/);
  assert.equal(ctx.fake.data.upload ?? null, null);
  assert.equal(ctx.fake.data.created ?? null, null);
  await ctx.fake.close();
});
