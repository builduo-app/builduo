/**
 * buildee dev: the app under `wrangler dev`, behind a local stand-in for the Builduo gateway that
 * signs every MCP request as a test user (so ctx.user works exactly as in production) and answers
 * ctx.notify by printing the email instead of sending it.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { devCors, forwardHeaders, isApiPath, isMcpPath, signIdentity, testUser } from "./gateway.mjs";
import { builduoUrl, readCredentials, readLink } from "./config.mjs";
import { CliError } from "./errors.mjs";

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
  if (process.env.BUILDEE_WRANGLER) return { cmd: process.execPath, args: [process.env.BUILDEE_WRANGLER] };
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
/** Whether the project turns the Builduo-connected switch on in its .dev.vars (or .env). */
export function projectIsConnected(dir) {
  const own = [".dev.vars", ".env"].map((f) => path.join(dir, f)).find((f) => fs.existsSync(f));
  if (!own) return false;
  const line = fs
    .readFileSync(own, "utf8")
    .split("\n")
    .reverse()
    .find((l) => /^\s*BUILDUO_CONNECTED\s*=/.test(l));
  const value = line ? line.slice(line.indexOf("=") + 1).trim().replace(/^["']|["']$/g, "") : "";
  return /^(1|true|yes|on)$/i.test(value);
}

function writeDevEnvFile(dir, values) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "buildee-dev-"));
  fs.chmodSync(tmp, 0o700);
  const file = path.join(tmp, "dev.env");
  const own = [".dev.vars", ".env"].map((f) => path.join(dir, f)).find((f) => fs.existsSync(f));
  const lines = [own ? fs.readFileSync(own, "utf8").trimEnd() : "", ...Object.entries(values).map(([k, v]) => `${k}=${JSON.stringify(v)}`)];
  fs.writeFileSync(file, lines.filter(Boolean).join("\n") + "\n", { mode: 0o600 });
  return { file, cleanup: () => fs.rmSync(tmp, { recursive: true, force: true }) };
}

export async function dev(dir, flags = {}, log = console.log) {
  if (!fs.existsSync(path.join(dir, "wrangler.jsonc")) && !fs.existsSync(path.join(dir, "wrangler.json"))) {
    throw new CliError("No wrangler.jsonc here. Run buildee dev in a Buildee project (npm create buildee-app).");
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
    { cwd: dir, stdio: ["ignore", "inherit", "inherit"], env: process.env },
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
      reject(new CliError(err.code === "EADDRINUSE" ? `Port ${port} is in use. Try buildee dev --port ${port + 1}.` : err.message)),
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
buildee dev: ${name} is running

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
