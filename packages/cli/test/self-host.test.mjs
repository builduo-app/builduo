/**
 * builduo self-host and builduo issuer as a process (spec "Testing Decisions", seam 2), against
 * the fake wrangler playing a Cloudflare account: which files are written, which wrangler steps
 * run in which order, which worker gets which secret, and the guards a re-run must respect.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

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

const WRANGLER = `{
  "$schema": "node_modules/wrangler/config-schema.json",
  // The worker name for local dev.
  "name": "invoices",
  "main": "src/index.ts",
  "compatibility_date": "2025-08-03",
  "compatibility_flags": ["nodejs_compat_v2"]
}
`;

function project({ wranglerText = WRANGLER, files = {}, urls = {} } = {}) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "builduo-selfhost-"));
  const account = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "builduo-account-")), "state.json");
  const all = {
    "package.json": JSON.stringify({ name: "invoices", dependencies: { "@builduo/framework": "^0.1.0" } }),
    "wrangler.jsonc": wranglerText,
    "src/index.ts": "export default { fetch: () => new Response('app') };\n",
    "node_modules/@builduo/gateway/package.json": "{}",
    "node_modules/@builduo/issuer/package.json": "{}",
    ...files,
  };
  for (const [rel, text] of Object.entries(all)) {
    if (text === null) continue;
    fs.mkdirSync(path.dirname(path.join(cwd, rel)), { recursive: true });
    fs.writeFileSync(path.join(cwd, rel), text);
  }
  const env = {
    BUILDUO_WRANGLER: path.join(here, "fake-wrangler.mjs"),
    BUILDUO_DRIZZLE_KIT: path.join(here, "fake-drizzle-kit.mjs"),
    FAKE_WRANGLER_STATE: account,
    FAKE_WRANGLER_URLS: JSON.stringify(urls),
    BUILDUO_FORCE_TTY: "",
    BUILDUO_DATABASE_URL: "",
  };
  const read = (rel) => fs.readFileSync(path.join(cwd, rel), "utf8");
  const exists = (rel) => fs.existsSync(path.join(cwd, rel));
  const cf = () => JSON.parse(fs.readFileSync(account, "utf8"));
  /** Every file in the project except node_modules, with contents. */
  const snapshot = () => {
    const out = {};
    const walk = (d, rel) => {
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        if (e.name === "node_modules") continue;
        const r = rel ? `${rel}/${e.name}` : e.name;
        if (e.isDirectory()) walk(path.join(d, e.name), r);
        else out[r] = fs.readFileSync(path.join(d, e.name), "utf8");
      }
    };
    walk(cwd, "");
    return out;
  };
  return { cwd, env, read, exists, cf, snapshot };
}

const ISSUER_FLAGS = ["--auth", "issuer", "--allowed-domains", "acme.com", "--mail-from", "sign-in@acme.com", "--app-name", "Acme invoices", "--yes"];
const commands = (cf) => cf.log.map((e) => `${e.worker}: ${e.args.join(" ")}`);

function assertNoSecretOnDisk(p) {
  const secrets = Object.values(p.cf().secrets).flatMap((s) => Object.values(s));
  assert.ok(secrets.length > 0);
  for (const [file, text] of Object.entries(p.snapshot())) {
    for (const s of secrets) assert.ok(!text.includes(s.trim()), `${file} contains a secret`);
  }
}

test("separate + issuer: three workers, the D1 database, secrets on the right workers, nothing secret on disk", async () => {
  const p = project();
  const res = await run(["self-host", "--layout", "separate", ...ISSUER_FLAGS], { cwd: p.cwd, env: p.env });
  assert.equal(res.code, 0, res.stderr + res.stdout);

  assert.deepEqual(commands(p.cf()), [
    "invoices: d1 create invoices-issuer",
    "invoices: deploy",
    "invoices-issuer: deploy",
    "invoices-gateway: deploy",
    "invoices-issuer: d1 migrations apply ISSUER_DB --remote",
    "invoices: secret list --format json",
    "invoices-gateway: secret list --format json",
    "invoices: secret put BUILDUO_GATEWAY_SECRET",
    "invoices-gateway: secret put BUILDUO_GATEWAY_SECRET",
    "invoices-issuer: secret list --format json",
    "invoices-issuer: secret put ISSUER_SIGNING_KEY",
    "invoices-issuer: deploy",
    "invoices-gateway: deploy",
  ]);

  const secrets = p.cf().secrets;
  assert.equal(secrets.invoices.BUILDUO_GATEWAY_SECRET, secrets["invoices-gateway"].BUILDUO_GATEWAY_SECRET);
  assert.ok(secrets.invoices.BUILDUO_GATEWAY_SECRET.length >= 32);
  const key = JSON.parse(secrets["invoices-issuer"].ISSUER_SIGNING_KEY);
  assert.deepEqual([key.kty, key.crv, typeof key.d], ["EC", "P-256", "string"]);
  assert.equal(secrets["invoices-issuer"].BUILDUO_GATEWAY_SECRET, undefined);
  assertNoSecretOnDisk(p);

  // The final deploys carry the URLs learned from the first ones
  const finalIssuer = p.cf().log.filter((e) => e.worker === "invoices-issuer" && e.args[0] === "deploy").at(-1);
  assert.deepEqual(finalIssuer.vars, {
    ISSUER_URL: "https://invoices-issuer.acct.workers.dev",
    RESOURCES: "https://invoices-gateway.acct.workers.dev",
    ALLOWED_EMAIL_DOMAINS: "acme.com",
    MAIL_FROM: "sign-in@acme.com",
    APP_NAME: "Acme invoices",
  });
  const gateway = JSON.parse(p.read("gateway/wrangler.jsonc").replace(/^\/\/.*$/gm, ""));
  assert.deepEqual(gateway.services, [{ binding: "APP", service: "invoices" }]);
  assert.deepEqual(gateway.vars, { OIDC_ISSUER: "https://invoices-issuer.acct.workers.dev", PUBLIC_URL: "https://invoices-gateway.acct.workers.dev", OIDC_REQUIRED_SCOPE: "mcp:tools" });
  const issuer = JSON.parse(p.read("issuer/wrangler.jsonc").replace(/^\/\/.*$/gm, ""));
  assert.equal(issuer.d1_databases[0].database_id, "db-invoices-issuer");
  assert.deepEqual(issuer.send_email, [{ name: "MAIL" }]);

  // Nothing in the app changed but its secret
  assert.equal(p.read("wrangler.jsonc"), WRANGLER);
  assert.equal(p.exists("src/worker.ts"), false);
  const state = JSON.parse(p.read("builduo.self-host.json"));
  assert.deepEqual([state.layout, state.auth, state.appUrl, state.issuerUrl], ["separate", "issuer", "https://invoices-gateway.acct.workers.dev", "https://invoices-issuer.acct.workers.dev"]);
  assert.match(res.stdout, /Connect MCP clients to https:\/\/invoices-gateway\.acct\.workers\.dev\/mcp/);
  assert.match(res.stdout, /changing it later signs everyone out/);
});

test("separate + oidc: two workers, the provider's issuer, and the manual steps printed", async () => {
  const p = project();
  const res = await run(["self-host", "--layout", "separate", "--auth", "oidc", "--issuer-url", "https://acme.okta.com", "--app-url", "https://tools.acme.com", "--yes"], { cwd: p.cwd, env: p.env });
  assert.equal(res.code, 0, res.stderr + res.stdout);
  assert.equal(p.exists("issuer/wrangler.jsonc"), false);
  assert.ok(!commands(p.cf()).some((c) => c.includes("d1") || c.includes("ISSUER_SIGNING_KEY")));
  const gateway = JSON.parse(p.read("gateway/wrangler.jsonc").replace(/^\/\/.*$/gm, ""));
  assert.deepEqual(gateway.vars, { OIDC_ISSUER: "https://acme.okta.com", PUBLIC_URL: "https://tools.acme.com" });
  assert.deepEqual(gateway.routes, [{ pattern: "tools.acme.com", custom_domain: true }]);
  // A custom domain: no deploy just to learn a URL
  assert.equal(p.cf().log.filter((e) => e.worker === "invoices-gateway" && e.args[0] === "deploy").length, 1);
  assert.match(res.stdout, /set the access token's audience to https:\/\/tools\.acme\.com/);
  assert.match(res.stdout, /dynamic client registration/);
});

test("single + issuer: a generated entry file, wrangler.jsonc updated with comments kept, src/index.ts untouched", async () => {
  const p = project();
  const before = p.read("src/index.ts");
  const res = await run(["self-host", "--layout", "single", ...ISSUER_FLAGS], { cwd: p.cwd, env: p.env });
  assert.equal(res.code, 0, res.stderr + res.stdout);
  assert.deepEqual(commands(p.cf()), [
    "invoices: d1 create invoices-issuer",
    "invoices: deploy",
    "invoices: d1 migrations apply ISSUER_DB --remote",
    "invoices: secret list --format json",
    "invoices: secret put BUILDUO_GATEWAY_SECRET",
    "invoices: secret list --format json",
    "invoices: secret put ISSUER_SIGNING_KEY",
    "invoices: deploy",
  ]);
  assert.equal(p.read("src/index.ts"), before);
  const worker = p.read("src/worker.ts");
  assert.match(worker, /^\/\/ Generated by `builduo self-host`/);
  assert.match(worker, /import app from "\.\/index";/);
  assert.match(worker, /createGatewayWorker\(\{ jwks: \(env\) => publicJwks\(env as IssuerEnv\) \}\)/);
  assert.match(worker, /isIssuerPath\(/);

  const config = p.read("wrangler.jsonc");
  assert.match(config, /\/\/ The worker name for local dev\./);
  assert.match(config, /"main": "src\/worker\.ts"/);
  const final = p.cf().log.filter((e) => e.args[0] === "deploy").at(-1);
  assert.equal(final.main, "src/worker.ts");
  assert.deepEqual(final.vars, {
    OIDC_ISSUER: "https://invoices.acct.workers.dev",
    PUBLIC_URL: "https://invoices.acct.workers.dev",
    OIDC_REQUIRED_SCOPE: "mcp:tools",
    ISSUER_URL: "https://invoices.acct.workers.dev",
    RESOURCES: "https://invoices.acct.workers.dev",
    ALLOWED_EMAIL_DOMAINS: "acme.com",
    MAIL_FROM: "sign-in@acme.com",
    APP_NAME: "Acme invoices",
  });
  // The first deploy was the app as it was, to learn its URL
  assert.equal(p.cf().log.find((e) => e.args[0] === "deploy").main, "src/index.ts");
  assertNoSecretOnDisk(p);
});

test("single + oidc: the entry file routes everything through the gateway", async () => {
  const p = project();
  const res = await run(["self-host", "--layout", "single", "--auth", "oidc", "--issuer-url", "https://acme.okta.com", "--yes"], { cwd: p.cwd, env: p.env });
  assert.equal(res.code, 0, res.stderr + res.stdout);
  const worker = p.read("src/worker.ts");
  assert.doesNotMatch(worker, /issuer/i);
  assert.match(worker, /gatewayWorker\.fetch/);
  assert.ok(!commands(p.cf()).some((c) => c.includes("d1")));
  assert.equal(p.cf().log.filter((e) => e.args[0] === "deploy").at(-1).vars.OIDC_ISSUER, "https://acme.okta.com");
});

for (const layout of ["single", "separate"]) {
  test(`${layout}: re-running with the same answers creates nothing, sets no secret and writes no file`, async () => {
    const p = project();
    assert.equal((await run(["self-host", "--layout", layout, ...ISSUER_FLAGS], { cwd: p.cwd, env: p.env })).code, 0);
    const files = p.snapshot();
    const logged = p.cf().log.length;
    // The recorded answers stand in for the flags
    const res = await run(["self-host", "--yes"], { cwd: p.cwd, env: p.env });
    assert.equal(res.code, 0, res.stderr + res.stdout);
    const again = commands({ log: p.cf().log.slice(logged) });
    assert.ok(!again.some((c) => /d1 create|secret put/.test(c)), again.join("\n"));
    assert.deepEqual(p.snapshot(), files);
  });
}

test("without a terminal, missing choices fail with the flags to pass, before anything runs", async () => {
  const p = project();
  const res = await run(["self-host", "--yes"], { cwd: p.cwd, env: p.env });
  assert.equal(res.code, 1);
  assert.match(res.stderr, /--layout single\|separate/);
  assert.match(res.stderr, /--auth issuer\|oidc/);
  assert.equal(fs.existsSync(p.env.FAKE_WRANGLER_STATE), false);

  const issuer = await run(["self-host", "--layout", "single", "--auth", "issuer", "--yes"], { cwd: p.cwd, env: p.env });
  assert.match(issuer.stderr, /--allowed-domains/);
  assert.match(issuer.stderr, /--mail-from/);
});

test("without --yes and no terminal, account changes are refused", async () => {
  const p = project();
  const res = await run(["self-host", "--layout", "single", ...ISSUER_FLAGS.filter((f) => f !== "--yes")], { cwd: p.cwd, env: p.env });
  assert.equal(res.code, 1);
  assert.match(res.stderr, /Re-run with --yes/);
  assert.equal(fs.existsSync(p.env.FAKE_WRANGLER_STATE), false);
});

test("in a terminal: asks for what's missing, recommends single, and confirms once before account changes", async () => {
  const p = project();
  // layout (Enter = single), auth (Enter = issuer), app URL (Enter), domains, emails, sender, app name (Enter), confirm
  const input = ["", "", "", "acme.com", "", "sign-in@acme.com", "", "y", ""].join("\n");
  const res = await run(["self-host"], { cwd: p.cwd, env: { ...p.env, BUILDUO_FORCE_TTY: "1" }, input });
  assert.equal(res.code, 0, res.stderr + res.stdout);
  assert.match(res.stdout, /single: one worker, one deploy.*\(recommended\)/);
  assert.equal(res.stdout.match(/Run these steps\?/g).length, 1);
  const state = JSON.parse(p.read("builduo.self-host.json"));
  assert.deepEqual([state.layout, state.auth, state.allowedDomains, state.mailFrom, state.appName], ["single", "issuer", ["acme.com"], "sign-in@acme.com", "invoices"]);
});

test("answering no at the confirmation changes nothing", async () => {
  const p = project();
  const res = await run(["self-host", "--layout", "single", ...ISSUER_FLAGS.filter((f) => f !== "--yes")], { cwd: p.cwd, env: { ...p.env, BUILDUO_FORCE_TTY: "1" }, input: "\nn\n" });
  assert.equal(res.code, 1);
  assert.match(res.stderr, /Nothing changed/);
  assert.equal(fs.existsSync(p.env.FAKE_WRANGLER_STATE), false);
  assert.equal(p.exists("src/worker.ts"), false);
});

test("changing the recorded layout or issuer URL needs --force, even with --yes", async () => {
  const p = project();
  assert.equal((await run(["self-host", "--layout", "single", ...ISSUER_FLAGS], { cwd: p.cwd, env: p.env })).code, 0);
  const layout = await run(["self-host", "--layout", "separate", "--yes"], { cwd: p.cwd, env: p.env });
  assert.equal(layout.code, 1);
  assert.match(layout.stderr, /signs everyone out/);
  assert.match(layout.stderr, /--force/);

  const url = await run(["self-host", "--app-url", "https://tools.acme.com", "--yes"], { cwd: p.cwd, env: p.env });
  assert.equal(url.code, 1);
  assert.match(url.stderr, /issuer URL would change from https:\/\/invoices\.acct\.workers\.dev to https:\/\/tools\.acme\.com/);

  const forced = await run(["self-host", "--app-url", "https://tools.acme.com", "--yes", "--force"], { cwd: p.cwd, env: p.env });
  assert.equal(forced.code, 0, forced.stderr);
  assert.equal(JSON.parse(p.read("builduo.self-host.json")).issuerUrl, "https://tools.acme.com");
});

test("an edited src/worker.ts isn't overwritten without --force", async () => {
  const p = project();
  assert.equal((await run(["self-host", "--layout", "single", ...ISSUER_FLAGS], { cwd: p.cwd, env: p.env })).code, 0);
  fs.appendFileSync(path.join(p.cwd, "src/worker.ts"), "\n// my change\n");
  const res = await run(["self-host", "--yes"], { cwd: p.cwd, env: p.env });
  assert.equal(res.code, 1);
  assert.match(res.stderr, /src\/worker\.ts was edited/);
  assert.match(p.read("src/worker.ts"), /my change/);
  const forced = await run(["self-host", "--yes", "--force"], { cwd: p.cwd, env: p.env });
  assert.equal(forced.code, 0, forced.stderr);
  assert.doesNotMatch(p.read("src/worker.ts"), /my change/);
});

/** A local server standing in for deployed workers' public endpoints. */
async function serve(handler) {
  const server = http.createServer(handler);
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return { url: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((r) => server.close(r)) };
}

test("single: refused, with the clashing routes listed, when the app's /openapi.json uses the issuer's paths", async () => {
  const app = await serve((req, res) => {
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ paths: { "/api/invoices": {}, "/oauth/callback": {}, "/sign-in": {} } }));
  });
  try {
    const p = project({ urls: { invoices: app.url } });
    const res = await run(["self-host", "--layout", "single", ...ISSUER_FLAGS], { cwd: p.cwd, env: p.env });
    assert.equal(res.code, 1);
    assert.match(res.stderr, /\/oauth\/callback/);
    assert.match(res.stderr, /\/sign-in/);
    assert.doesNotMatch(res.stderr, /\/api\/invoices/);
    assert.match(res.stderr, /--layout separate/);
    assert.equal(p.exists("src/worker.ts"), false);
  } finally {
    await app.close();
  }
});

test("--check passes on a matching deployment and reports a changed issuer URL", async () => {
  let reported = null;
  const site = await serve((req, res) => {
    res.setHeader("Content-Type", "application/json");
    if (req.url === "/.well-known/openid-configuration") res.end(JSON.stringify({ issuer: reported }));
    else res.end(JSON.stringify({ authorization_servers: [site.url] }));
  });
  try {
    const p = project({ urls: { invoices: site.url } });
    assert.equal((await run(["self-host", "--layout", "single", ...ISSUER_FLAGS], { cwd: p.cwd, env: p.env })).code, 0);
    reported = site.url;
    const ok = await run(["self-host", "--check"], { cwd: p.cwd, env: p.env });
    assert.equal(ok.code, 0, ok.stderr + ok.stdout);
    assert.match(ok.stdout, /matches builduo\.self-host\.json/);

    reported = "https://somewhere-else.example";
    const bad = await run(["self-host", "--check"], { cwd: p.cwd, env: p.env });
    assert.equal(bad.code, 1);
    assert.match(bad.stderr, /reports "https:\/\/somewhere-else\.example"/);
    assert.match(bad.stderr, /signs everyone out/);
  } finally {
    await site.close();
  }
});

test("the workers.dev default prints the stability warning; a custom domain doesn't", async () => {
  const p = project();
  const res = await run(["self-host", "--layout", "single", "--app-url", "https://tools.acme.com", ...ISSUER_FLAGS], { cwd: p.cwd, env: p.env });
  assert.equal(res.code, 0, res.stderr);
  assert.doesNotMatch(res.stdout, /signs everyone out/);
  assert.match(p.read("wrangler.jsonc"), /"pattern": "tools\.acme\.com"/);
});

test("a Node project gets the not-supported-yet message", async () => {
  const p = project({ files: { "wrangler.jsonc": null, "package.json": JSON.stringify({ name: "x", dependencies: { "@builduo/node": "^0.1.0" } }) }, wranglerText: null });
  fs.rmSync(path.join(p.cwd, "wrangler.jsonc"), { force: true });
  const res = await run(["self-host", "--layout", "separate", ...ISSUER_FLAGS], { cwd: p.cwd, env: p.env });
  assert.equal(res.code, 1);
  assert.match(res.stderr, /Node apps \(@builduo\/node\) aren't supported by `builduo self-host` yet/);
});

test("builduo issuer users and revoke run against the recorded D1 database", async () => {
  const p = project();
  assert.equal((await run(["self-host", "--layout", "separate", ...ISSUER_FLAGS], { cwd: p.cwd, env: p.env })).code, 0);
  const results = JSON.stringify([{ results: [{ id: "usr_aaaaaaaaaaaaaaaaaaaaaaaaaa", email: "ada@acme.com", created_at: 1764547200, blocked_at: null, clients: 2 }] }]);
  const list = await run(["issuer", "users"], { cwd: p.cwd, env: { ...p.env, FAKE_WRANGLER_D1_RESULTS: results } });
  assert.equal(list.code, 0, list.stderr);
  assert.match(list.stdout, /ada@acme\.com\tusr_a+\t2025-12-01\t2\tactive/);
  const listed = p.cf().log.at(-1);
  assert.equal(listed.worker, "invoices-issuer");
  assert.deepEqual(listed.args.slice(0, 5), ["d1", "execute", "invoices-issuer", "--remote", "--json"]);

  const revoked = await run(["issuer", "revoke", "Ada@Acme.com"], { cwd: p.cwd, env: p.env });
  assert.equal(revoked.code, 0, revoked.stderr);
  const sql = p.cf().log.at(-1).sql;
  assert.match(sql, /blocked_at = unixepoch\(\)/);
  assert.match(sql, /DELETE FROM sessions/);
  assert.match(sql, /DELETE FROM refresh_tokens/);
  assert.match(sql, /UPDATE grants SET revoked_at/);
  assert.match(sql, /'ada@acme\.com'/);
  assert.match(revoked.stdout, /an hour at most/);

  const injection = await run(["issuer", "revoke", "x'; DROP TABLE users; --@a.b"], { cwd: p.cwd, env: p.env });
  assert.equal(injection.code, 1);
  assert.notEqual(p.cf().log.at(-1).sql, undefined);
  assert.doesNotMatch(p.cf().log.at(-1).sql, /DROP TABLE/);
});

// ── The app's database ───────────────────────────────────────────

const DB_URL = "postgres://app:s3cret-pw@db.example.com/invoices";
const SCHEMA = {
  "drizzle.config.ts": "export default {};\n",
  "src/db/schema.ts": "export const invoices = {};\n",
  "node_modules/@builduo/framework/package.json": JSON.stringify({ version: "0.3.0" }),
};
const OIDC_FLAGS = ["--auth", "oidc", "--issuer-url", "https://id.acme.com", "--yes"];

function assertUrlNowhere(p, res) {
  for (const [file, text] of Object.entries(p.snapshot())) assert.ok(!text.includes("s3cret-pw"), `${file} contains the connection string`);
  assert.ok(!(res.stdout + res.stderr).includes("s3cret-pw"), "the output shows the connection string");
  assert.ok(!JSON.stringify(p.cf().log.map((e) => e.args)).includes("s3cret-pw"), "a logged command line shows the connection string");
}

test("postgres through Hyperdrive (single): created, bound, first migration generated and applied before any deploy", async () => {
  const p = project({ files: SCHEMA });
  const res = await run(["self-host", "--layout", "single", "--database", "postgres", "--db-connection", "hyperdrive", ...ISSUER_FLAGS], {
    cwd: p.cwd,
    env: { ...p.env, BUILDUO_DATABASE_URL: DB_URL },
  });
  assert.equal(res.code, 0, res.stderr + res.stdout);
  const cmds = commands(p.cf());
  assert.deepEqual(cmds.slice(0, 4), ["invoices: d1 create invoices-issuer", "invoices: hyperdrive create invoices-db --connection-string=…", "drizzle-kit: generate", "drizzle-kit: migrate"]);
  assert.ok(cmds.indexOf("drizzle-kit: migrate") < cmds.indexOf("invoices: deploy"));
  assert.equal(p.cf().hyperdrive["invoices-db"].connectionString, DB_URL);
  const migrate = p.cf().log.find((e) => e.worker === "drizzle-kit" && e.args[0] === "migrate");
  assert.equal(migrate.databaseUrl, DB_URL);
  assert.equal(p.cf().log.find((e) => e.args[0] === "generate").databaseUrl, null);

  const config = JSON.parse(p.read("wrangler.jsonc").replace(/^\s*\/\/.*$/gm, ""));
  assert.deepEqual(config.hyperdrive, [{ binding: "HYPERDRIVE", id: "ab".repeat(16) }]);
  assert.ok(p.exists("drizzle/0000_first.sql"));
  assert.equal(p.cf().secrets.invoices.DATABASE_URL, undefined);
  const state = JSON.parse(p.read("builduo.self-host.json"));
  assert.deepEqual(state.database, { kind: "postgres", connection: "hyperdrive", hyperdriveId: "ab".repeat(16) });
  assert.match(res.stdout, /Postgres through Hyperdrive/);
  assertUrlNowhere(p, res);

  // A re-run without the connection string keeps the database and applies nothing
  const logged = p.cf().log.length;
  const again = await run(["self-host", "--yes"], { cwd: p.cwd, env: p.env });
  assert.equal(again.code, 0, again.stderr + again.stdout);
  const later = commands({ log: p.cf().log.slice(logged) });
  assert.ok(!later.some((c) => c.includes("hyperdrive create") || c.startsWith("drizzle-kit")), later.join("\n"));
  assert.match(again.stdout, /no migrations were applied/);
  assert.deepEqual(JSON.parse(p.read("builduo.self-host.json")).database, state.database);
});

test("postgres direct (separate): DATABASE_URL secret on the app worker only, existing migrations applied, no generate", async () => {
  const p = project({ files: { ...SCHEMA, "drizzle/0000_init.sql": "SELECT 1;\n", "drizzle/meta/_journal.json": "{}" } });
  const res = await run(["self-host", "--layout", "separate", "--database", "postgres", "--db-connection", "direct", ...OIDC_FLAGS], {
    cwd: p.cwd,
    env: { ...p.env, BUILDUO_DATABASE_URL: DB_URL },
  });
  assert.equal(res.code, 0, res.stderr + res.stdout);
  const cmds = commands(p.cf());
  assert.equal(cmds[0], "drizzle-kit: migrate");
  assert.ok(!cmds.some((c) => c.includes("generate") || c.includes("hyperdrive")));
  assert.equal(p.cf().secrets.invoices.DATABASE_URL, DB_URL);
  assert.equal(p.cf().secrets["invoices-gateway"].DATABASE_URL, undefined);
  assert.equal(p.read("wrangler.jsonc"), WRANGLER);
  assert.deepEqual(JSON.parse(p.read("builduo.self-host.json")).database, { kind: "postgres", connection: "direct" });
  assertUrlNowhere(p, res);
});

test("postgres through Hyperdrive (separate): the binding goes in the app's own wrangler.jsonc, comments kept", async () => {
  const p = project({ files: { ...SCHEMA, "drizzle/meta/_journal.json": "{}" } });
  const res = await run(["self-host", "--layout", "separate", "--database", "postgres", "--db-connection", "hyperdrive", ...OIDC_FLAGS], {
    cwd: p.cwd,
    env: { ...p.env, BUILDUO_DATABASE_URL: DB_URL },
  });
  assert.equal(res.code, 0, res.stderr + res.stdout);
  const text = p.read("wrangler.jsonc");
  assert.match(text, /\/\/ The worker name for local dev\./);
  assert.deepEqual(JSON.parse(text.replace(/^\s*\/\/.*$/gm, "")).hyperdrive, [{ binding: "HYPERDRIVE", id: "ab".repeat(16) }]);
  const appDeploy = p.cf().log.find((e) => e.worker === "invoices" && e.args[0] === "deploy");
  assert.ok(appDeploy, "the app was deployed");
  assertUrlNowhere(p, res);
});

test("a project with a schema: the database is asked for, and without a terminal the missing settings say how", async () => {
  const p = project({ files: SCHEMA });
  const res = await run(["self-host", "--layout", "single", ...OIDC_FLAGS], { cwd: p.cwd, env: p.env });
  assert.equal(res.code, 1);
  assert.match(res.stderr, /--database postgres\|none/);
  assert.equal(fs.existsSync(p.env.FAKE_WRANGLER_STATE), false);

  const url = await run(["self-host", "--layout", "single", "--database", "postgres", "--db-connection", "direct", ...OIDC_FLAGS], { cwd: p.cwd, env: p.env });
  assert.equal(url.code, 1);
  assert.match(url.stderr, /BUILDUO_DATABASE_URL=postgres:\/\/…/);

  const bad = await run(["self-host", "--layout", "single", "--database", "postgres", "--db-connection", "direct", ...OIDC_FLAGS], {
    cwd: p.cwd,
    env: { ...p.env, BUILDUO_DATABASE_URL: "mysql://nope" },
  });
  assert.equal(bad.code, 1);
  assert.match(bad.stderr, /must start with postgres:\/\//);
});

test("in a terminal: picks Postgres through Hyperdrive by default and reads the connection string", async () => {
  const p = project({ files: SCHEMA });
  // app URL (Enter), database (Enter = postgres), connection (Enter = hyperdrive), connection string, confirm
  const input = ["", "", "", DB_URL, "y", ""].join("\n");
  const res = await run(["self-host", "--layout", "single", "--auth", "oidc", "--issuer-url", "https://id.acme.com", "--app-name", "Invoices"], {
    cwd: p.cwd,
    env: { ...p.env, BUILDUO_FORCE_TTY: "1" },
    input,
  });
  assert.equal(res.code, 0, res.stderr + res.stdout);
  assert.match(res.stdout, /Neon \(free tier at neon\.com\)/);
  assert.equal(p.cf().hyperdrive["invoices-db"].connectionString, DB_URL);
  assert.ok(p.exists("drizzle/0000_first.sql"));
});

test("--database none and a project without a schema: no database steps", async () => {
  const p = project({ files: SCHEMA });
  const res = await run(["self-host", "--layout", "single", "--database", "none", ...OIDC_FLAGS], { cwd: p.cwd, env: p.env });
  assert.equal(res.code, 0, res.stderr + res.stdout);
  assert.ok(!commands(p.cf()).some((c) => c.includes("hyperdrive") || c.startsWith("drizzle-kit") || c.includes("DATABASE_URL")));
  assert.deepEqual(JSON.parse(p.read("builduo.self-host.json")).database, { kind: "none" });

  const plain = project();
  assert.equal((await run(["self-host", "--layout", "single", ...OIDC_FLAGS], { cwd: plain.cwd, env: plain.env })).code, 0);
  assert.equal(JSON.parse(plain.read("builduo.self-host.json")).database, undefined);
});

test("Hyperdrive is refused with a framework that can't read it", async () => {
  const p = project({ files: { ...SCHEMA, "node_modules/@builduo/framework/package.json": JSON.stringify({ version: "0.2.0" }) } });
  const res = await run(["self-host", "--layout", "single", "--database", "postgres", "--db-connection", "hyperdrive", ...OIDC_FLAGS], {
    cwd: p.cwd,
    env: { ...p.env, BUILDUO_DATABASE_URL: DB_URL },
  });
  assert.equal(res.code, 1);
  assert.match(res.stderr, /@builduo\/framework 0\.3\.0 or later/);
  assert.equal(fs.existsSync(p.env.FAKE_WRANGLER_STATE), false);
});

test("--check verifies the database: the Hyperdrive config and binding, or the DATABASE_URL secret", async () => {
  const site = await serve((req, res) => {
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ authorization_servers: ["https://id.acme.com"] }));
  });
  try {
    const p = project({ files: SCHEMA, urls: { invoices: site.url } });
    const flags = ["self-host", "--layout", "single", "--database", "postgres", "--db-connection", "hyperdrive", ...OIDC_FLAGS];
    assert.equal((await run(flags, { cwd: p.cwd, env: { ...p.env, BUILDUO_DATABASE_URL: DB_URL } })).code, 0);
    const ok = await run(["self-host", "--check"], { cwd: p.cwd, env: p.env });
    assert.equal(ok.code, 0, ok.stderr + ok.stdout);
    assert.match(ok.stdout, /Hyperdrive (ab)+ exists/);

    const account = p.cf();
    delete account.hyperdrive;
    fs.writeFileSync(p.env.FAKE_WRANGLER_STATE, JSON.stringify(account));
    const gone = await run(["self-host", "--check"], { cwd: p.cwd, env: p.env });
    assert.equal(gone.code, 1);
    assert.match(gone.stderr, /isn't in the account/);
  } finally {
    await site.close();
  }
});

// ── Apps on D1 ───────────────────────────────────────────────────

const D1_WRANGLER = WRANGLER.replace(
  '"compatibility_flags": ["nodejs_compat_v2"]',
  '"compatibility_flags": ["nodejs_compat_v2"],\n  "d1_databases": [{ "binding": "DB", "database_name": "invoices", "database_id": "local", "migrations_dir": "drizzle" }]',
);
const D1_FILES = {
  "drizzle.config.ts": 'export default defineConfig({ out: "./drizzle", schema: "./src/db/schema.ts", dialect: "sqlite" });\n',
  "src/db/schema.ts": 'export const invoices = sqliteTable("invoices", {});\n',
  "drizzle/0000_init.sql": "CREATE TABLE invoices (id text);\n",
  "drizzle/meta/_journal.json": "{}",
};

test("an app on D1 (single): its database created and bound as DB, migrations applied before any deploy, no question asked", async () => {
  const p = project({ wranglerText: D1_WRANGLER, files: D1_FILES });
  // No --database and no terminal: the schema decides
  const res = await run(["self-host", "--layout", "single", ...OIDC_FLAGS], { cwd: p.cwd, env: p.env });
  assert.equal(res.code, 0, res.stderr + res.stdout);
  const cmds = commands(p.cf());
  assert.deepEqual(cmds.slice(0, 2), ["invoices: d1 create invoices-db", "invoices: d1 migrations apply DB --remote"]);
  assert.ok(cmds.indexOf("invoices: d1 migrations apply DB --remote") < cmds.indexOf("invoices: deploy"));
  assert.ok(!cmds.some((c) => c.includes("hyperdrive") || c.startsWith("drizzle-kit") || c.includes("DATABASE_URL")));

  const text = p.read("wrangler.jsonc");
  assert.match(text, /\/\/ The worker name for local dev\./);
  const config = JSON.parse(text.replace(/^\s*\/\/.*$/gm, ""));
  assert.deepEqual(config.d1_databases, [{ binding: "DB", database_name: "invoices-db", database_id: "db-invoices-db", migrations_dir: "drizzle" }]);
  assert.deepEqual(JSON.parse(p.read("builduo.self-host.json")).database, { kind: "d1", name: "invoices-db", databaseId: "db-invoices-db" });
  assert.match(res.stdout, /Cloudflare D1/);

  // A re-run creates nothing and applies new migrations again (D1 skips the ones it has)
  const logged = p.cf().log.length;
  assert.equal((await run(["self-host", "--yes"], { cwd: p.cwd, env: p.env })).code, 0);
  const later = commands({ log: p.cf().log.slice(logged) });
  assert.ok(!later.some((c) => c.includes("d1 create invoices-db")), later.join("\n"));
  assert.ok(later.includes("invoices: d1 migrations apply DB --remote"));
});

test("an app on D1 (separate): bound in the app's own config, first migration generated when there's none", async () => {
  const files = { ...D1_FILES, "drizzle/0000_init.sql": null, "drizzle/meta/_journal.json": null };
  const p = project({ wranglerText: D1_WRANGLER, files });
  const res = await run(["self-host", "--layout", "separate", ...OIDC_FLAGS], { cwd: p.cwd, env: p.env });
  assert.equal(res.code, 0, res.stderr + res.stdout);
  const cmds = commands(p.cf());
  assert.deepEqual(cmds.slice(0, 3), ["invoices: d1 create invoices-db", "drizzle-kit: generate", "invoices: d1 migrations apply DB --remote"]);
  assert.equal(JSON.parse(p.read("wrangler.jsonc").replace(/^\s*\/\/.*$/gm, "")).d1_databases[0].database_id, "db-invoices-db");
  assert.ok(p.exists("drizzle/0000_first.sql"));
});

test("an app on D1: a database id already in wrangler.jsonc is kept; Postgres flags are refused", async () => {
  const p = project({ wranglerText: D1_WRANGLER.replace('"database_name": "invoices", "database_id": "local"', '"database_name": "mine", "database_id": "abc-123"'), files: D1_FILES });
  const res = await run(["self-host", "--layout", "single", ...OIDC_FLAGS], { cwd: p.cwd, env: p.env });
  assert.equal(res.code, 0, res.stderr + res.stdout);
  assert.ok(!commands(p.cf()).some((c) => c.includes("d1 create invoices-db")));
  assert.deepEqual(JSON.parse(p.read("builduo.self-host.json")).database, { kind: "d1", name: "mine", databaseId: "abc-123" });

  const pg = project({ wranglerText: D1_WRANGLER, files: D1_FILES });
  const refused = await run(["self-host", "--layout", "single", "--database", "postgres", ...OIDC_FLAGS], { cwd: pg.cwd, env: pg.env });
  assert.equal(refused.code, 1);
  assert.match(refused.stderr, /its database is D1/);
  const notD1 = project({ files: SCHEMA });
  const wrong = await run(["self-host", "--layout", "single", "--database", "d1", ...OIDC_FLAGS], { cwd: notD1.cwd, env: notD1.env });
  assert.equal(wrong.code, 1);
  assert.match(wrong.stderr, /--database d1 needs a SQLite schema/);
});

test("--check verifies an app's D1 database and its binding", async () => {
  const site = await serve((req, res) => {
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ authorization_servers: ["https://id.acme.com"] }));
  });
  try {
    const p = project({ wranglerText: D1_WRANGLER, files: D1_FILES, urls: { invoices: site.url } });
    assert.equal((await run(["self-host", "--layout", "single", ...OIDC_FLAGS], { cwd: p.cwd, env: p.env })).code, 0);
    const ok = await run(["self-host", "--check"], { cwd: p.cwd, env: p.env });
    assert.equal(ok.code, 0, ok.stderr + ok.stdout);
    assert.match(ok.stdout, /the D1 database invoices-db exists/);
    assert.match(ok.stdout, /binds it as DB/);
  } finally {
    await site.close();
  }
});

// ── Static pages ─────────────────────────────────────────────────

test("static files at the app's own paths are refused before anything runs; pages elsewhere are fine", async () => {
  const withAssets = WRANGLER.replace('"compatibility_flags": ["nodejs_compat_v2"]', '"compatibility_flags": ["nodejs_compat_v2"],\n  "assets": { "directory": "./public", "binding": "ASSETS" }');
  const bad = project({ wranglerText: withAssets, files: { "public/index.html": "<h1>hi</h1>", "public/api/data.json": "{}", "public/sign-in.html": "x", "public/.well-known/x.txt": "x" } });
  const res = await run(["self-host", "--layout", "single", ...OIDC_FLAGS], { cwd: bad.cwd, env: bad.env });
  assert.equal(res.code, 1);
  assert.match(res.stderr, /Static pages can't use the app's own paths/);
  assert.match(res.stderr, /public\/\.well-known\/x\.txt\n\s+public\/api\/data\.json\n\s+public\/sign-in\.html/);
  assert.doesNotMatch(res.stderr, /public\/index\.html/);
  assert.equal(fs.existsSync(bad.env.FAKE_WRANGLER_STATE), false);

  const good = project({ wranglerText: withAssets, files: { "public/index.html": "<h1>hi</h1>", "public/play/index.html": "x", "public/.assetsignore": "# nothing" } });
  assert.equal((await run(["self-host", "--layout", "single", ...OIDC_FLAGS], { cwd: good.cwd, env: good.env })).code, 0);
});
