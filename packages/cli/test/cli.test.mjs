/**
 * The buildee CLI run as a process in a temp directory against a fake Builduo (plan 3.3 seam):
 * exit codes, stdout, and the requests the fake received.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { startFakeBuilduo, file } from "./fake-builduo.mjs";

const BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "bin", "buildee.mjs");

function run(args, { cwd, env, input, onStdout } = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [BIN, ...args], { cwd, env: { ...process.env, ...env }, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => {
      stdout += d;
      onStdout?.(stdout, child);
    });
    child.stderr.on("data", (d) => (stderr += d));
    if (input !== undefined) child.stdin.end(input);
    else child.stdin.end();
    child.on("exit", (code) => resolve({ code, stdout, stderr }));
  });
}

async function setup(state) {
  const fake = await startFakeBuilduo(state);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "buildee-home-"));
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "buildee-proj-"));
  // Not "headless", so login picks the browser flow unless --device is given
  const env = { BUILDEE_CONFIG_DIR: home, BUILDUO_URL: fake.url, SSH_CONNECTION: "", SSH_TTY: "", DISPLAY: ":0" };
  return { fake, home, cwd, env };
}

/** Log in by following the printed authorize link, as a browser would. */
async function loggedIn(ctx) {
  let followed = false;
  const res = await run(["login", "--no-browser"], {
    cwd: ctx.cwd,
    env: ctx.env,
    onStdout: (out) => {
      const link = out.match(/(http:\/\/127\.0\.0\.1:\d+\/oauth\/authorize\S+)/)?.[1];
      if (link && !followed) {
        followed = true;
        fetch(link).catch(() => {});
      }
    },
  });
  return res;
}

test("login: browser OAuth with PKCE and the control-plane resource; credentials kept private", async () => {
  const ctx = await setup();
  const res = await loggedIn(ctx);
  assert.equal(res.code, 0, res.stderr);
  assert.match(res.stdout, /Logged in to .* as dev@example\.com \(Acme\)/);

  const authorize = ctx.fake.received.find((r) => r.path === "/oauth/authorize");
  assert.equal(authorize.query.code_challenge_method, "S256");
  assert.equal(authorize.query.resource, `${ctx.fake.url}/mcp`);
  assert.match(authorize.query.redirect_uri, /^http:\/\/127\.0\.0\.1:\d+\/callback$/);
  const token = ctx.fake.received.find((r) => r.path === "/oauth/token");
  assert.equal(token.body.resource, `${ctx.fake.url}/mcp`);

  const credFile = path.join(ctx.home, "credentials.json");
  assert.equal(fs.statSync(credFile).mode & 0o777, 0o600);
  const who = await run(["whoami"], { cwd: ctx.cwd, env: ctx.env });
  assert.match(who.stdout, /dev@example\.com/);
  await ctx.fake.close();
});

test("login --device: prints a code for any browser and polls until approved", async () => {
  const ctx = await setup();
  const res = await run(["login", "--device", "--poll-ms", "20"], { cwd: ctx.cwd, env: ctx.env });
  assert.equal(res.code, 0, res.stderr);
  assert.match(res.stdout, /open http:\/\/127\.0\.0\.1:\d+\/oauth\/device in any browser and enter the code:\s+BCDF-GHJK/);
  assert.match(res.stdout, /Logged in to .* as dev@example\.com/);
  const polls = ctx.fake.received.filter((r) => r.path === "/oauth/token");
  assert.ok(polls.length >= 2, "kept polling while pending");
  assert.equal(polls[0].body.resource, `${ctx.fake.url}/mcp`);
  await ctx.fake.close();
});

test("login --device: a client registered before device sign-in is replaced; a denial is reported", async () => {
  const ctx = await setup();
  fs.mkdirSync(ctx.home, { recursive: true });
  fs.writeFileSync(
    path.join(ctx.home, "credentials.json"),
    JSON.stringify({ accounts: { [ctx.fake.url]: { clientId: "old-client" } }, current: ctx.fake.url }),
  );
  ctx.fake.device.deny = true;
  const res = await run(["login", "--device", "--poll-ms", "20"], { cwd: ctx.cwd, env: ctx.env });
  assert.equal(res.code, 1);
  assert.match(res.stderr, /denied in the browser/);
  assert.equal(ctx.fake.registrations(), 1);
  await ctx.fake.close();
});

test("login picks the device flow over SSH", async () => {
  const ctx = await setup();
  const res = await run(["login", "--poll-ms", "20"], { cwd: ctx.cwd, env: { ...ctx.env, SSH_CONNECTION: "10.0.0.1 22 10.0.0.2 22" } });
  assert.equal(res.code, 0, res.stderr);
  assert.match(res.stdout, /enter the code/);
  await ctx.fake.close();
});

test("commands that need a login say so", async () => {
  const ctx = await setup();
  const res = await run(["link", "p1"], { cwd: ctx.cwd, env: ctx.env });
  assert.equal(res.code, 1);
  assert.match(res.stderr, /not logged in.*buildee login/);
  await ctx.fake.close();
});

test("link downloads the current revision; pull updates, keeps local edits and never merges", async () => {
  const ctx = await setup({
    source: { revisionId: "rev-1", files: [file("src/tools.ts", "v1"), file("AGENTS.md", "guide"), file("src/old.ts", "old")] },
  });
  await loggedIn(ctx);

  const linked = await run(["link", "p1"], { cwd: ctx.cwd, env: ctx.env });
  assert.equal(linked.code, 0, linked.stderr);
  assert.match(linked.stdout, /Downloaded 3 files at revision rev-1/);
  assert.equal(fs.readFileSync(path.join(ctx.cwd, "src/tools.ts"), "utf8"), "v1");
  const link = JSON.parse(fs.readFileSync(path.join(ctx.cwd, ".buildee/project.json"), "utf8"));
  assert.equal(link.revisionId, "rev-1");
  assert.equal(link.projectId, "p1");

  // Up to date
  assert.match((await run(["pull"], { cwd: ctx.cwd, env: ctx.env })).stdout, /Already up to date/);

  // A request_change lands rev-2 (tools.ts and AGENTS.md changed, old.ts removed); meanwhile
  // tools.ts was edited locally
  fs.writeFileSync(path.join(ctx.cwd, "src/tools.ts"), "mine");
  ctx.fake.data.source = { revisionId: "rev-2", files: [file("src/tools.ts", "v2"), file("AGENTS.md", "guide 2")] };
  const pulled = await run(["pull"], { cwd: ctx.cwd, env: ctx.env });
  assert.equal(pulled.code, 0, pulled.stderr);
  assert.equal(fs.readFileSync(path.join(ctx.cwd, "AGENTS.md"), "utf8"), "guide 2");
  assert.equal(fs.readFileSync(path.join(ctx.cwd, "src/tools.ts"), "utf8"), "mine");
  assert.equal(fs.readFileSync(path.join(ctx.cwd, "src/tools.ts.remote"), "utf8"), "v2");
  assert.ok(!fs.existsSync(path.join(ctx.cwd, "src/old.ts")));
  assert.match(pulled.stdout, /Changed both here and on Builduo[\s\S]*src\/tools\.ts/);
  assert.equal(JSON.parse(fs.readFileSync(path.join(ctx.cwd, ".buildee/project.json"), "utf8")).revisionId, "rev-2");
  await ctx.fake.close();
});

test("link refuses to overwrite different local files without --force", async () => {
  const ctx = await setup({ source: { revisionId: "rev-1", files: [file("src/tools.ts", "remote")] } });
  await loggedIn(ctx);
  fs.mkdirSync(path.join(ctx.cwd, "src"));
  fs.writeFileSync(path.join(ctx.cwd, "src/tools.ts"), "local");
  const refused = await run(["link", "p1"], { cwd: ctx.cwd, env: ctx.env });
  assert.equal(refused.code, 1);
  assert.match(refused.stderr, /already exist here[\s\S]*src\/tools\.ts[\s\S]*--force/);
  assert.equal(fs.readFileSync(path.join(ctx.cwd, "src/tools.ts"), "utf8"), "local");
  const forced = await run(["link", "p1", "--force"], { cwd: ctx.cwd, env: ctx.env });
  assert.equal(forced.code, 0, forced.stderr);
  assert.equal(fs.readFileSync(path.join(ctx.cwd, "src/tools.ts"), "utf8"), "remote");
  await ctx.fake.close();
});

test("secrets set reads the value from stdin and never prints it; --value is refused", async () => {
  const ctx = await setup();
  await loggedIn(ctx);
  await run(["link", "p1"], { cwd: ctx.cwd, env: ctx.env });

  const res = await run(["secrets", "set", "STRIPE_KEY"], { cwd: ctx.cwd, env: ctx.env, input: "sk_test_supersecret\n" });
  assert.equal(res.code, 0, res.stderr);
  assert.match(res.stdout, /Set STRIPE_KEY\. The live app has it now/);
  assert.doesNotMatch(res.stdout + res.stderr, /supersecret/);
  const put = ctx.fake.received.find((r) => r.method === "PUT");
  assert.equal(put.path, "/api/v1/projects/p1/secrets/STRIPE_KEY");
  assert.equal(put.body.value, "sk_test_supersecret");

  const onArgs = await run(["secrets", "set", "STRIPE_KEY", "--value", "sk_x"], { cwd: ctx.cwd, env: ctx.env });
  assert.equal(onArgs.code, 1);
  assert.match(onArgs.stderr, /shell history/);

  const list = await run(["secrets", "list"], { cwd: ctx.cwd, env: ctx.env });
  assert.match(list.stdout, /MISSING\s+STRIPE_KEY/);
  await ctx.fake.close();
});

test("logs prints tool calls and errors oldest first", async () => {
  const ctx = await setup({
    logs: {
      since: "2026-11-23T00:00:00.000Z",
      ioLogging: false,
      entries: [
        { at: "2026-11-23T10:05:00.000Z", kind: "tool_call", level: "error", tool: "mark_paid", status: "error", ms: 40, caller: "ps_abc…", clientId: "c" },
        { at: "2026-11-23T10:00:00.000Z", kind: "log", level: "error", errorClass: "TypeError", request: "POST /mcp", status: 500, outcome: "ok" },
      ],
    },
  });
  await loggedIn(ctx);
  await run(["link", "p1"], { cwd: ctx.cwd, env: ctx.env });
  const res = await run(["logs", "--since", "2h", "--tool", "mark_paid"], { cwd: ctx.cwd, env: ctx.env });
  assert.equal(res.code, 0, res.stderr);
  const lines = res.stdout.trim().split("\n");
  assert.match(lines[0], /10:00:00Z\s+ERROR\s+TypeError\s+POST \/mcp\s+500/);
  assert.match(lines[1], /10:05:00Z\s+ERROR\s+mark_paid\s+40ms/);
  const req = ctx.fake.received.find((r) => r.path === "/api/v1/projects/p1/logs");
  assert.deepEqual(req.query, { since: "2h", tool: "mark_paid" });
  await ctx.fake.close();
});

test("settings shows and changes a bring-your-own project's MCP path; dev picks it up", async () => {
  const ctx = await setup();
  ctx.fake.data.project.kind = "byo";
  await loggedIn(ctx);
  await run(["link", "p1"], { cwd: ctx.cwd, env: ctx.env });
  const res = await run(["settings", "--mcp-path", "/api/mcp", "--entry", "src/server.ts"], { cwd: ctx.cwd, env: ctx.env });
  assert.equal(res.code, 0, res.stderr);
  assert.match(res.stdout, /MCP path\s+\/api\/mcp/);
  assert.match(res.stdout, /entry\s+src\/server\.ts/);
  const patch = ctx.fake.received.find((r) => r.method === "PATCH");
  assert.deepEqual(patch.body, { mcpPath: "/api/mcp", entry: "src/server.ts" });
  assert.equal(JSON.parse(fs.readFileSync(path.join(ctx.cwd, ".buildee/project.json"), "utf8")).mcpPath, "/api/mcp");

  ctx.fake.data.project.kind = "buildee";
  const refused = await run(["settings", "--mcp-path", "/x"], { cwd: ctx.cwd, env: ctx.env });
  assert.equal(refused.code, 1);
  assert.match(refused.stderr, /Only bring-your-own projects/);
  await ctx.fake.close();
});

test("an expired access token is refreshed", async () => {
  const ctx = await setup();
  await loggedIn(ctx);
  const credFile = path.join(ctx.home, "credentials.json");
  const store = JSON.parse(fs.readFileSync(credFile, "utf8"));
  store.accounts[ctx.fake.url].expiresAt = Date.now() - 1000;
  fs.writeFileSync(credFile, JSON.stringify(store));
  const res = await run(["link", "p1"], { cwd: ctx.cwd, env: ctx.env });
  assert.equal(res.code, 0, res.stderr);
  assert.equal(JSON.parse(fs.readFileSync(credFile, "utf8")).accounts[ctx.fake.url].accessToken, "at-2");
  await ctx.fake.close();
});

test("deploy says it isn't available yet", async () => {
  const res = await run(["deploy"], { cwd: os.tmpdir() });
  assert.equal(res.code, 2);
  assert.match(res.stderr, /isn't available yet/);
});
