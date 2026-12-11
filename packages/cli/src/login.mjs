/**
 * builduo login: OAuth 2.1 against Builduo (authorization code + PKCE, loopback redirect on any
 * free port, RFC 8252), for the control-plane audience. The browser does the sign-in and consent;
 * the CLI gets the code on 127.0.0.1 and keeps the tokens in its credentials file.
 */
import crypto from "node:crypto";
import http from "node:http";
import { spawn } from "node:child_process";
import { readCredentials, saveCredentials, deleteCredentials } from "./config.mjs";
import { CliError } from "./errors.mjs";
import { client } from "./api.mjs";

const b64url = (buf) => Buffer.from(buf).toString("base64url");
const DEVICE_GRANT = "urn:ietf:params:oauth:grant-type:device_code";

/** No browser can open here: an SSH session, or Linux without a display. */
export function headless(env = process.env) {
  return Boolean(env.SSH_CONNECTION || env.SSH_TTY || (process.platform === "linux" && !env.DISPLAY && !env.WAYLAND_DISPLAY));
}

async function registerClient(meta) {
  const reg = await fetch(meta.registration_endpoint, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify({
      client_name: "builduo CLI",
      redirect_uris: ["http://127.0.0.1/callback"],
      grant_types: ["authorization_code", "refresh_token", DEVICE_GRANT],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    }),
  });
  const body = await json(reg, "Client registration");
  if (!reg.ok || !body.client_id) throw new CliError(`Builduo refused to register the CLI: ${body.error_description ?? reg.status}`);
  return body.client_id;
}

async function finishLogin(url, meta, clientId, resource, tokens, log) {
  saveCredentials(url, {
    clientId,
    tokenEndpoint: meta.token_endpoint,
    resource,
    accessToken: tokens.access_token,
    refreshToken: tokens.refresh_token ?? null,
    expiresAt: tokens.expires_in ? Date.now() + tokens.expires_in * 1000 : null,
  });
  const me = await client(url).get("/me");
  saveCredentials(url, { ...readCredentials(url), email: me.email, name: me.name ?? null });
  log(`Logged in to ${url} as ${me.email}${me.organization?.name ? ` (${me.organization.name})` : ""}.`);
  return me;
}

async function metadata(url) {
  const metaRes = await fetch(`${url}/.well-known/oauth-authorization-server`).catch((err) => {
    throw new CliError(`Can't reach Builduo at ${url}: ${err.cause?.code ?? err.message}`);
  });
  if (!metaRes.ok) throw new CliError(`${url} doesn't look like Builduo (no OAuth metadata).`);
  return json(metaRes, "Builduo");
}

/**
 * Device code flow (RFC 8628): print a link and a code to enter in any browser, then poll until
 * the person approves. For SSH sessions and machines without a browser.
 */
export async function loginWithDeviceCode(url, flags = {}, log = console.log) {
  const meta = await metadata(url);
  if (!meta.device_authorization_endpoint) throw new CliError(`${url} doesn't support device sign-in yet; run \`builduo login\` on a machine with a browser.`);
  const resource = `${url}/mcp`;
  let clientId = readCredentials(url)?.clientId ?? (await registerClient(meta));

  const ask = () =>
    fetch(meta.device_authorization_endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
      body: new URLSearchParams({ client_id: clientId, resource, scope: "mcp:tools" }),
    });
  let res = await ask();
  let started = await json(res, "Device authorization");
  if (!res.ok && started.error === "unauthorized_client") {
    // A client registered before device sign-in existed: register a new one
    clientId = await registerClient(meta);
    res = await ask();
    started = await json(res, "Device authorization");
  }
  if (!res.ok) throw new CliError(`Builduo refused device sign-in: ${started.error_description ?? started.error ?? res.status}`);

  log(`To sign in, open ${started.verification_uri} in any browser and enter the code:\n\n    ${started.user_code}\n`);
  log(`(or open ${started.verification_uri_complete})\nWaiting for you to approve…`);

  let interval = Number(started.interval ?? 5) * 1000;
  const deadline = Date.now() + Number(started.expires_in ?? 600) * 1000;
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  while (Date.now() < deadline) {
    await sleep(Number(flags["poll-ms"] ?? interval));
    const tokenRes = await fetch(meta.token_endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
      body: new URLSearchParams({ grant_type: DEVICE_GRANT, device_code: started.device_code, client_id: clientId, resource }),
    });
    const body = await json(tokenRes, "The token endpoint");
    if (tokenRes.ok && body.access_token) return finishLogin(url, meta, clientId, resource, body, log);
    if (body.error === "authorization_pending") continue;
    if (body.error === "slow_down") {
      interval += 5000;
      continue;
    }
    if (body.error === "access_denied") throw new CliError("The sign-in was denied in the browser.");
    if (body.error === "expired_token") break;
    throw new CliError(`Sign-in failed: ${body.error_description ?? body.error ?? tokenRes.status}`);
  }
  throw new CliError("The code expired before it was approved. Run `builduo login --device` again.");
}

async function json(res, what) {
  const text = await res.text();
  try {
    return JSON.parse(text);
  } catch {
    throw new CliError(`${what} answered ${res.status}, not JSON`);
  }
}

function openBrowser(url) {
  const [cmd, args] =
    process.platform === "darwin" ? ["open", [url]] : process.platform === "win32" ? ["cmd", ["/c", "start", "", url]] : ["xdg-open", [url]];
  try {
    const child = spawn(cmd, args, { stdio: "ignore", detached: true });
    child.on("error", () => {});
    child.unref();
  } catch {
    // The URL is printed anyway
  }
}

/**
 * Listen on 127.0.0.1 (a free port) for the browser to come back to /callback. Resolves with the
 * port once listening; `code` settles when the browser returns (or on timeout).
 */
function startLoopback(state, timeoutMs) {
  let settle;
  const code = new Promise((resolve, reject) => (settle = { resolve, reject }));
  code.catch(() => {});
  const server = http.createServer((req, res) => {
    const u = new URL(req.url ?? "/", "http://127.0.0.1");
    if (u.pathname !== "/callback") {
      res.writeHead(404).end();
      return;
    }
    const done = (status, message, result) => {
      res.writeHead(status, { "Content-Type": "text/html; charset=utf-8" });
      res.end(`<!doctype html><title>builduo</title><p style="font-family:system-ui">${message}</p>`);
      clearTimeout(timer);
      result instanceof Error ? settle.reject(result) : settle.resolve(result);
    };
    if (u.searchParams.get("state") !== state) {
      return done(400, "This sign-in doesn't match. Run builduo login again.", new CliError("Sign-in state mismatch"));
    }
    const error = u.searchParams.get("error");
    if (error) {
      return done(400, "Sign-in was cancelled. You can close this tab.", new CliError(`Sign-in failed: ${u.searchParams.get("error_description") || error}`));
    }
    const value = u.searchParams.get("code");
    if (!value) return done(400, "No code came back. Run builduo login again.", new CliError("No authorization code"));
    done(200, "You're signed in to the builduo CLI. You can close this tab.", value);
  });
  const timer = setTimeout(() => settle.reject(new CliError("Timed out waiting for the browser sign-in.")), timeoutMs);
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () =>
      resolve({
        port: server.address().port,
        code,
        close: () => {
          clearTimeout(timer);
          server.close();
          server.closeAllConnections?.();
        },
      }),
    );
  });
}

export async function login(url, flags = {}, log = console.log) {
  if (flags.device || (headless() && !flags.browser)) return loginWithDeviceCode(url, flags, log);
  const meta = await metadata(url);
  const resource = `${url}/mcp`;

  // The loopback server first: its port goes into the redirect URI
  const state = b64url(crypto.randomBytes(16));
  const callback = await startLoopback(state, Number(flags.timeout ?? 300) * 1000);
  const redirectUri = `http://127.0.0.1:${callback.port}/callback`;

  try {
    // One registered client per Builduo; loopback redirects match on any port
    const clientId = readCredentials(url)?.clientId ?? (await registerClient(meta));

    const verifier = b64url(crypto.randomBytes(32));
    const challenge = b64url(crypto.createHash("sha256").update(verifier).digest());
    const authorize = new URL(meta.authorization_endpoint);
    for (const [k, v] of Object.entries({
      response_type: "code",
      client_id: clientId,
      redirect_uri: redirectUri,
      code_challenge: challenge,
      code_challenge_method: "S256",
      state,
      resource,
      ...(meta.scopes_supported?.includes("mcp:tools") ? { scope: "mcp:tools" } : {}),
    })) {
      authorize.searchParams.set(k, v);
    }

    log(`Opening your browser to sign in to ${url}.`);
    log(`If it doesn't open, visit:\n\n  ${authorize}\n`);
    log("(No browser on this machine? Run `builduo login --device`.)");
    if (!flags["no-browser"]) openBrowser(authorize.toString());

    const code = await callback.code;
    const tokenRes = await fetch(meta.token_endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        redirect_uri: redirectUri,
        client_id: clientId,
        code_verifier: verifier,
        resource,
      }),
    });
    const tokens = await json(tokenRes, "The token endpoint");
    if (!tokenRes.ok || !tokens.access_token) throw new CliError(`Sign-in failed: ${tokens.error_description ?? tokens.error ?? tokenRes.status}`);
    return await finishLogin(url, meta, clientId, resource, tokens, log);
  } finally {
    callback.close();
  }
}

export function logout(url, log = console.log) {
  // The session stays listed in the dashboard until revoked there; locally it's gone
  if (deleteCredentials(url)) log(`Logged out of ${url}. Revoke the session in the dashboard to end it everywhere.`);
  else log(`You weren't logged in to ${url}.`);
}
