/**
 * builduo dev for real: a project from create-builduo-app under wrangler dev, behind the local
 * gateway stand-in. The framework's /mcp sees the signed test user (a forged header is stripped)
 * and ctx.notify is printed instead of sent.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { hyperdriveLocalEnv, projectIsConnected } from "../src/dev.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const V2 = path.resolve(here, "..", "..", "..");
const BIN = path.join(here, "..", "bin", "builduo.mjs");
const CREATE = path.join(V2, "packages", "create-builduo-app", "bin", "create-builduo-app.mjs");
const hasWrangler = fs.existsSync(path.join(V2, "node_modules", ".bin", "wrangler"));

const freePort = () =>
  new Promise((resolve) => {
    const s = net.createServer().listen(0, "127.0.0.1", () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });

test("dev serves /mcp as a signed test user and prints ctx.notify", { skip: !hasWrangler && "wrangler not installed", timeout: 120_000 }, async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "builduo-dev-"));
  assert.equal(spawnSync(process.execPath, [CREATE, "app", "--no-install"], { cwd: tmp }).status, 0);
  const dir = path.join(tmp, "app");
  fs.symlinkSync(path.join(V2, "node_modules"), path.join(dir, "node_modules"));
  fs.writeFileSync(
    path.join(dir, "src", "tools.ts"),
    `import { z } from "zod";
import { defineTools, tool } from "@builduo/framework";
export default defineTools([
  tool({ name: "whoami", description: "Who is calling", input: z.object({}),
    handler: async (_i, ctx) => { await ctx.notify(ctx.user!, { subject: "hi", text: "from dev" }); return { user: ctx.user, tenant: ctx.tenant, myKey: ctx.secrets.get("MY_KEY") ?? null }; } }),
]);
`,
  );

  // The project's own local settings still reach the worker
  fs.writeFileSync(path.join(dir, ".dev.vars"), 'MY_KEY="from-dev-vars"\nBUILDUO_CONNECTED="true"\n');
  // A static page in public/
  fs.writeFileSync(path.join(dir, "public", "index.html"), "<!doctype html><title>Home</title><h1>Hello from public</h1>\n");

  const port = await freePort();
  const child = spawn(process.execPath, [BIN, "dev", "--port", String(port), "--user-email", "ana@example.com"], {
    cwd: dir,
    env: { ...process.env, BUILDUO_CONFIG_DIR: tmp },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let out = "";
  child.stdout.on("data", (d) => (out += d));
  child.stderr.on("data", (d) => (out += d));
  try {
    const deadline = Date.now() + 90_000;
    while (!out.includes("is running")) {
      if (Date.now() > deadline || child.exitCode !== null) assert.fail(`dev didn't start:\n${out}`);
      await new Promise((r) => setTimeout(r, 250));
    }
    assert.match(out, new RegExp(`MCP URL\\s+http://localhost:${port}/mcp`));

    const res = await fetch(`http://127.0.0.1:${port}/mcp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        "X-Builduo-User-Id": "ps_forged",
        Authorization: "Bearer stripped",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "whoami", arguments: {} } }),
    });
    assert.equal(res.status, 200);
    const text = await res.text();
    const json = JSON.parse(text.startsWith("{") ? text : text.split("\n").find((l) => l.startsWith("data: ")).slice(6));
    const result = JSON.parse(json.result.content[0].text);
    assert.equal(result.user.email, "ana@example.com");
    assert.equal(result.user.authSource, "gateway");
    assert.match(result.user.id, /^ps_dev/);
    assert.equal(result.tenant.id, "dev-tenant");
    assert.equal(result.myKey, "from-dev-vars");

    // Static pages are served from public/, with no sign-in
    const page = await fetch(`http://127.0.0.1:${port}/`);
    assert.equal(page.status, 200);
    assert.match(page.headers.get("content-type") ?? "", /text\/html/);
    assert.match(await page.text(), /Hello from public/);

    // The dev gateway secret is passed in a private file, never on a command line
    const ps = spawnSync("ps", ["-ax", "-o", "args"], { encoding: "utf8" }).stdout;
    const workers = ps.split("\n").filter((l) => /wrangler|workerd/.test(l) && l.includes(dir));
    assert.ok(workers.some((l) => l.includes("--env-file")), "wrangler gets the settings by file");
    assert.deepEqual(workers.filter((l) => /BUILDUO_GATEWAY_SECRET|--var/.test(l)), []);

    await new Promise((r) => setTimeout(r, 300));
    assert.match(out, /\[notify\] email to ana@example\.com — hi\nfrom dev/);
  } finally {
    child.kill("SIGTERM");
    await new Promise((r) => child.once("exit", r));
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("dev follows the project's Builduo-connected setting, off by default", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "builduo-connected-"));
  try {
    assert.equal(projectIsConnected(dir), false);
    fs.writeFileSync(path.join(dir, ".dev.vars"), 'MY_KEY="x"\n');
    assert.equal(projectIsConnected(dir), false);
    fs.writeFileSync(path.join(dir, ".dev.vars"), 'BUILDUO_CONNECTED="true"\n');
    assert.equal(projectIsConnected(dir), true);
    fs.writeFileSync(path.join(dir, ".dev.vars"), "BUILDUO_CONNECTED=true\nBUILDUO_CONNECTED=false\n");
    assert.equal(projectIsConnected(dir), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a Hyperdrive binding gets the project's local DATABASE_URL as its stand-in, or a placeholder", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "builduo-dev-hd-"));
  fs.writeFileSync(path.join(dir, "wrangler.jsonc"), '{\n  // comment\n  "name": "x",\n  "hyperdrive": [{ "binding": "HYPERDRIVE", "id": "abc" }],\n}\n');
  assert.deepEqual(hyperdriveLocalEnv(dir), { env: { CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE: "postgres://localhost:5432/postgres" }, missing: true });
  fs.writeFileSync(path.join(dir, ".dev.vars"), 'DATABASE_URL="postgres://me@localhost/app"\n');
  assert.deepEqual(hyperdriveLocalEnv(dir), { env: { CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE: "postgres://me@localhost/app" }, missing: false });
  fs.writeFileSync(path.join(dir, "wrangler.jsonc"), '{ "name": "x" }');
  assert.deepEqual(hyperdriveLocalEnv(dir), { env: {}, missing: false });
});

test("an app on D1: dev applies drizzle/ to a local D1 database and the tools store rows in it", { skip: !hasWrangler && "wrangler not installed", timeout: 120_000 }, async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "builduo-dev-d1-"));
  assert.equal(spawnSync(process.execPath, [CREATE, "app", "--database", "d1", "--no-install"], { cwd: tmp }).status, 0);
  const dir = path.join(tmp, "app");
  fs.symlinkSync(path.join(V2, "node_modules"), path.join(dir, "node_modules"));
  const port = await freePort();
  const child = spawn(process.execPath, [BIN, "dev", "--port", String(port)], { cwd: dir, env: { ...process.env, BUILDUO_CONFIG_DIR: tmp }, stdio: ["ignore", "pipe", "pipe"] });
  let out = "";
  child.stdout.on("data", (d) => (out += d));
  child.stderr.on("data", (d) => (out += d));
  const callTool = async (name, args) => {
    const res = await fetch(`http://127.0.0.1:${port}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
    });
    const text = await res.text();
    const json = JSON.parse(text.startsWith("{") ? text : text.split("\n").find((l) => l.startsWith("data: ")).slice(6));
    assert.ok(!json.result.isError, json.result.content[0].text);
    return JSON.parse(json.result.content[0].text);
  };
  try {
    const deadline = Date.now() + 90_000;
    while (!out.includes("is running")) {
      if (Date.now() > deadline || child.exitCode !== null) assert.fail(`dev didn't start:\n${out}`);
      await new Promise((r) => setTimeout(r, 250));
    }
    assert.match(out, /Applying drizzle\/ to the local D1 database/);
    const { invoice } = await callTool("add_invoice", { client: "Acme", amount: 42, dueDate: "2030-01-01" });
    assert.equal(invoice.paid, false);
    assert.deepEqual((await callTool("list_invoices", {})).invoices.map((i) => i.client), ["Acme"]);
  } finally {
    child.kill("SIGTERM");
    await new Promise((r) => child.once("exit", r));
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
