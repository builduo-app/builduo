/**
 * builduo dev: the app under `wrangler dev`, behind a local stand-in for the Builduo gateway that
 * signs every MCP request as a test user (so ctx.user works exactly as in production) and answers
 * ctx.notify by printing the email instead of sending it.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { devCors, forwardHeaders, isApiPath, isMcpPath, signIdentity, testUser } from "./gateway.mjs";
import { builduoUrl, readCredentials, readLink } from "./config.mjs";
import { CliError } from "./errors.mjs";
import { parse as parseJsonc } from "jsonc-parser";

const NOTIFY_PATH = "/api/apps/notify";

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

function wranglerCommand(dir) {
  if (process.env.BUILDUO_WRANGLER) return { cmd: process.execPath, args: [process.env.BUILDUO_WRANGLER] };
  const local = path.join(dir, "node_modules", ".bin", process.platform === "win32" ? "wrangler.cmd" : "wrangler");
  if (fs.existsSync(local)) return { cmd: local, args: [] };
  return { cmd: process.platform === "win32" ? "npx.cmd" : "npx", args: ["--yes", "wrangler"] };
}

function workerName(dir) {
  try {
    const text = fs.readFileSync(path.join(dir, "wrangler.jsonc"), "utf8");
    return text.match(/"name"\s*:\s*"([^"]+)"/)?.[1] ?? path.basename(dir);
  } catch {
    return path.basename(dir);
  }
}

async function waitForUpstream(port, child, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new CliError(`wrangler dev exited (code ${child.exitCode}). See its output above.`);
    try {
      await fetch(`http://127.0.0.1:${port}/`, { signal: AbortSignal.timeout(1000) });
      return;
    } catch {
      await new Promise((r) => setTimeout(r, 300));
    }
  }
  throw new CliError("wrangler dev didn't start in time.");
}

/**
 * The worker's local settings as a private env file: the project's .dev.vars (or .env, the files
 * wrangler would read itself) followed by the dev gateway values, so ours win. Passed with
 * --env-file so the secret never appears in the process list. Returns the file and a cleanup.
 */
/** A value from the project's .dev.vars (or .env), or "". */
function devVar(dir, name) {
  const own = [".dev.vars", ".env"].map((f) => path.join(dir, f)).find((f) => fs.existsSync(f));
  if (!own) return "";
  const line = fs
    .readFileSync(own, "utf8")
    .split("\n")
    .reverse()
    .find((l) => new RegExp(`^\\s*${name}\\s*=`).test(l));
  return line ? line.slice(line.indexOf("=") + 1).trim().replace(/^["']|["']$/g, "") : "";
}

/** Whether the project turns the Builduo-connected switch on in its .dev.vars (or .env). */
export function projectIsConnected(dir) {
  return /^(1|true|yes|on)$/i.test(devVar(dir, "BUILDUO_CONNECTED"));
}

/**
 * Local stand-ins for Hyperdrive bindings (builduo self-host --db-connection hyperdrive): wrangler dev
 * refuses one without a local connection string, so each gets the project's local DATABASE_URL.
 */
/**
 * The local D1 database's migrations (an app on D1: a binding named DB): applied before the worker
 * starts, so the local copy has the tables of the code. Returns whether it ran.
 */
function applyLocalD1Migrations(dir, log) {
  const file = ["wrangler.jsonc", "wrangler.json"].map((f) => path.join(dir, f)).find((f) => fs.existsSync(f));
  const config = file ? parseJsonc(fs.readFileSync(file, "utf8"), [], { allowTrailingComma: true }) : {};
  const db = (config?.d1_databases ?? []).find((d) => d.binding === "DB");
  if (!db) return false;
  const migrations = path.join(dir, db.migrations_dir ?? "migrations");
  if (!fs.existsSync(migrations) || !fs.readdirSync(migrations).some((f) => f.endsWith(".sql"))) return false;
  log("Applying drizzle/ to the local D1 database…");
  const { cmd, args } = wranglerCommand(dir);
  const r = spawnSync(cmd, [...args, "d1", "migrations", "apply", "DB", "--local"], { cwd: dir, stdio: ["ignore", "inherit", "inherit"], env: { ...process.env, CI: "1" } });
  if (r.status !== 0) throw new CliError("Applying the migrations to the local D1 database failed (output above). Fix the migration, then run builduo dev again.");
  return true;
}

export function hyperdriveLocalEnv(dir) {
  const file = ["wrangler.jsonc", "wrangler.json"].map((f) => path.join(dir, f)).find((f) => fs.existsSync(f));
  const config = file ? parseJsonc(fs.readFileSync(file, "utf8"), [], { allowTrailingComma: true }) : {};
  const env = {};
  const local = devVar(dir, "DATABASE_URL");
  for (const h of config?.hyperdrive ?? []) {
    const key = `CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_${h.binding}`;
    if (h.localConnectionString || process.env[key]) continue;
    env[key] = local || "postgres://localhost:5432/postgres";
  }
  return { env, missing: Object.keys(env).length > 0 && !local };
}

function writeDevEnvFile(dir, values) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "builduo-dev-"));
  fs.chmodSync(tmp, 0o700);
  const file = path.join(tmp, "dev.env");
  const own = [".dev.vars", ".env"].map((f) => path.join(dir, f)).find((f) => fs.existsSync(f));
  const lines = [own ? fs.readFileSync(own, "utf8").trimEnd() : "", ...Object.entries(values).map(([k, v]) => `${k}=${JSON.stringify(v)}`)];
  fs.writeFileSync(file, lines.filter(Boolean).join("\n") + "\n", { mode: 0o600 });
  return { file, cleanup: () => fs.rmSync(tmp, { recursive: true, force: true }) };
}

export async function dev(dir, flags = {}, log = console.log) {
  if (!fs.existsSync(path.join(dir, "wrangler.jsonc")) && !fs.existsSync(path.join(dir, "wrangler.json"))) {
    throw new CliError("No wrangler.jsonc here. Run builduo dev in a Builduo project (npm create builduo-app).");
  }
  const port = Number(flags.port ?? 8787);
  const upstreamPort = await freePort();
  const secret = crypto.randomBytes(32).toString("hex");
  const link = readLink(dir);
  const mcpPath = flags["mcp-path"] ?? link?.mcpPath ?? "/mcp";
  const logged = readCredentials(builduoUrl(flags, link));
  const user = testUser({
    email: flags["user-email"] ?? logged?.email ?? "dev@localhost",
    name: flags["user-name"] ?? logged?.name ?? "Dev User",
  });
  const origin = `http://localhost:${port}`;
  const name = workerName(dir);

  const envFile = writeDevEnvFile(dir, {
    BUILDUO_GATEWAY_SECRET: secret,
    WORKER_NAME: name,
    // Where ctx.notify goes when the project is connected to Builduo: this process (printed)
    BUILDUO_URL: `http://127.0.0.1:${port}`,
  });
  // The project's own setting (BUILDUO_CONNECTED in .dev.vars) decides; off by default
  const connected = projectIsConnected(dir);
  applyLocalD1Migrations(dir, log);
  const hyperdrive = hyperdriveLocalEnv(dir);
  if (hyperdrive.missing) log("Hyperdrive is bound but .dev.vars has no DATABASE_URL: ctx.db points at postgres://localhost:5432/postgres locally.");
  const { cmd, args } = wranglerCommand(dir);
  const child = spawn(
    cmd,
    [
      ...args,
      "dev",
      "--port", String(upstreamPort),
      "--ip", "127.0.0.1",
      "--env-file", envFile.file,
      ...(flags["wrangler-args"] ? String(flags["wrangler-args"]).split(" ").filter(Boolean) : []),
    ],
    { cwd: dir, stdio: ["ignore", "inherit", "inherit"], env: { ...process.env, ...hyperdrive.env } },
  );

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? "/", origin);
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const body = Buffer.concat(chunks);

      if (req.method === "POST" && url.pathname === NOTIFY_PATH) {
        // ctx.notify: print instead of emailing
        let msg = {};
        try {
          msg = JSON.parse(body.toString("utf8"));
        } catch {}
        log(`\n[notify] email to ${msg.to === user.id ? user.email : msg.to}${msg.subject ? ` — ${msg.subject}` : ""}\n${msg.text ?? ""}\n`);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ id: `dev-${crypto.randomUUID()}`, status: "sent" }));
        return;
      }
      if (url.pathname.startsWith("/__")) {
        res.writeHead(404).end();
        return;
      }

      // A local frontend on another port calls /api: allow any loopback origin (dev only)
      const cors = isApiPath(url.pathname) ? devCors(req.headers.origin) : {};
      if (req.method === "OPTIONS" && isApiPath(url.pathname)) {
        res.writeHead(204, cors).end();
        return;
      }

      const headers = forwardHeaders(req.headers);
      if (isMcpPath(url.pathname, mcpPath) || (isApiPath(url.pathname) && !url.pathname.startsWith("/api/external"))) {
        Object.assign(headers, await signIdentity(user, { secret, method: req.method ?? "GET", path: url.pathname }));
      }
      const upstream = await fetch(`http://127.0.0.1:${upstreamPort}${url.pathname}${url.search}`, {
        method: req.method,
        headers,
        body: ["GET", "HEAD"].includes(req.method ?? "GET") ? undefined : body,
        redirect: "manual",
      });
      const out = {};
      upstream.headers.forEach((v, k) => {
        if (!["content-encoding", "content-length", "transfer-encoding", "connection"].includes(k)) out[k] = v;
      });
      res.writeHead(upstream.status, { ...out, ...cors });
      if (upstream.body) {
        for await (const chunk of upstream.body) res.write(chunk);
      }
      res.end();
    } catch (err) {
      if (!res.headersSent) res.writeHead(502, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "bad_gateway", message: `The app isn't answering: ${err.message}` }));
    }
  });

  const stop = () => {
    server.close();
    if (child.exitCode === null) child.kill("SIGTERM");
    envFile.cleanup();
  };
  child.once("exit", () => envFile.cleanup());
  process.once("SIGINT", () => (stop(), process.exit(130)));
  process.once("SIGTERM", () => (stop(), process.exit(143)));

  await new Promise((resolve, reject) => {
    server.once("error", (err) =>
      reject(new CliError(err.code === "EADDRINUSE" ? `Port ${port} is in use. Try builduo dev --port ${port + 1}.` : err.message)),
    );
    server.listen(port, "127.0.0.1", resolve);
  });

  try {
    await waitForUpstream(upstreamPort, child, Number(flags["start-timeout"] ?? 60) * 1000);
  } catch (err) {
    stop();
    throw err;
  }

  const mcpUrl = `${origin}${mcpPath}`;
  log(`
builduo dev: ${name} is running

  MCP URL      ${mcpUrl}
  Signed in as ${user.name} <${user.email}> (test user; ctx.user.id = ${user.id})
  Inspector    npx @modelcontextprotocol/inspector   → Transport: Streamable HTTP, URL: ${mcpUrl}
  Claude Code  claude mcp add --transport http ${name}-dev ${mcpUrl}

${
    connected
      ? "ctx.notify emails are printed here, not sent."
      : "Not connected to Builduo (BUILDUO_CONNECTED isn't set in .dev.vars): ctx.notify and ctx.oomol are off."
  } Ctrl+C to stop.
`);

  await new Promise((resolve) => child.once("exit", resolve));
  server.close();
  return child.exitCode ?? 0;
}
