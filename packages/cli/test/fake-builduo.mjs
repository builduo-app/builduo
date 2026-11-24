/**
 * A fake Builduo for running the CLI as a process: OAuth (metadata, DCR, authorize that approves
 * at once, token with PKCE check, refresh) and the /api/v1 endpoints. Records what it received.
 */
import crypto from "node:crypto";
import http from "node:http";

const DEVICE_GRANT = "urn:ietf:params:oauth:grant-type:device_code";

export async function startFakeBuilduo(state = {}) {
  const received = [];
  const device = { polls: 0, deny: false };
  let registrations = 0;
  const codes = new Map();
  const tokens = new Set(["at-1"]);
  const data = {
    me: { userId: "u1", email: "dev@example.com", name: "Dana Dev", organization: { id: "o1", name: "Acme" } },
    projects: [{ projectId: "p1", name: "Invoices", url: "https://invoices-k3f9.builduo.app", deployed: true }],
    project: { projectId: "p1", name: "Invoices", slug: "invoices-k3f9", kind: "buildee", mcpPath: "/mcp", url: "https://invoices-k3f9.builduo.app" },
    source: { revisionId: "rev-1", files: [] },
    secrets: [{ name: "STRIPE_KEY", set: false, required: true, description: "Stripe key" }],
    logs: { since: "2026-11-23T00:00:00.000Z", entries: [], ioLogging: false },
    ...state,
  };

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, "http://x");
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const raw = Buffer.concat(chunks).toString("utf8");
    const body = req.headers["content-type"]?.includes("json") && raw ? JSON.parse(raw) : Object.fromEntries(new URLSearchParams(raw));
    received.push({ method: req.method, path: url.pathname, query: Object.fromEntries(url.searchParams), body, auth: req.headers.authorization });
    const send = (status, obj, headers = {}) => {
      res.writeHead(status, { "Content-Type": "application/json", ...headers });
      res.end(obj === undefined ? "" : JSON.stringify(obj));
    };
    const origin = `http://127.0.0.1:${server.address().port}`;

    if (url.pathname === "/.well-known/oauth-authorization-server") {
      return send(200, {
        issuer: origin,
        authorization_endpoint: `${origin}/oauth/authorize`,
        token_endpoint: `${origin}/oauth/token`,
        registration_endpoint: `${origin}/oauth/register`,
        device_authorization_endpoint: `${origin}/oauth/device_authorization`,
        scopes_supported: ["mcp:tools"],
      });
    }
    if (url.pathname === "/oauth/register") {
      registrations += 1;
      return send(201, { client_id: body.grant_types?.includes(DEVICE_GRANT) ? "cli-client" : "old-client" });
    }
    if (url.pathname === "/oauth/device_authorization") {
      if (body.client_id !== "cli-client") return send(400, { error: "unauthorized_client" });
      device.polls = 0;
      return send(200, {
        device_code: "dev-code-1",
        user_code: "BCDF-GHJK",
        verification_uri: `${origin}/oauth/device`,
        verification_uri_complete: `${origin}/oauth/device?user_code=BCDF-GHJK`,
        expires_in: 600,
        interval: 1,
      });
    }
    if (url.pathname === "/oauth/authorize") {
      const code = crypto.randomUUID();
      codes.set(code, url.searchParams.get("code_challenge"));
      const back = new URL(url.searchParams.get("redirect_uri"));
      back.searchParams.set("code", code);
      back.searchParams.set("state", url.searchParams.get("state"));
      res.writeHead(302, { Location: back.toString() });
      return res.end();
    }
    if (url.pathname === "/oauth/token") {
      if (body.grant_type === "authorization_code") {
        const challenge = codes.get(body.code);
        const expected = crypto.createHash("sha256").update(body.code_verifier ?? "").digest("base64url");
        if (!challenge || challenge !== expected) return send(400, { error: "invalid_grant" });
        return send(200, { access_token: "at-1", refresh_token: "rt-1", expires_in: 3600, token_type: "Bearer" });
      }
      if (body.grant_type === DEVICE_GRANT) {
        if (body.device_code !== "dev-code-1") return send(400, { error: "invalid_grant" });
        device.polls += 1;
        if (device.polls < 2) return send(400, { error: "authorization_pending" });
        if (device.deny) return send(400, { error: "access_denied" });
        return send(200, { access_token: "at-1", refresh_token: "rt-1", expires_in: 3600 });
      }
      if (body.grant_type === "refresh_token" && body.refresh_token === "rt-1") {
        tokens.add("at-2");
        return send(200, { access_token: "at-2", refresh_token: "rt-2", expires_in: 3600 });
      }
      return send(400, { error: "invalid_grant" });
    }

    if (url.pathname.startsWith("/api/v1/")) {
      const token = req.headers.authorization?.replace(/^Bearer /, "");
      if (!tokens.has(token)) return send(401, { error: "invalid_token" });
      const p = url.pathname.slice("/api/v1".length);
      if (p === "/me") return send(200, data.me);
      if (p === "/projects") return send(200, { projects: data.projects, nextCursor: null });
      if (p === "/projects/p1") return send(200, data.project);
      if (p === "/projects/p1/source") {
        if (!data.source) return send(404, { code: "NO_REVISION", message: "This project has no deployed code yet, so there's nothing to pull." });
        return send(200, data.source);
      }
      if (p === "/projects/p1/secrets" && req.method === "GET") return send(200, { secrets: data.secrets, setUrl: `${origin}/projects/p1/workspace/settings` });
      const secret = p.match(/^\/projects\/p1\/secrets\/([A-Za-z_0-9]+)$/);
      if (secret && req.method === "PUT") return send(200, { name: secret[1], set: true, live: true });
      if (p === "/projects/p1/logs") return send(200, data.logs);
      if (p === "/projects/p1/settings" && req.method === "PATCH") {
        if (data.project.kind !== "byo") return send(409, { code: "NOT_AVAILABLE", message: "Only bring-your-own projects have an MCP path, entry or build command; Buildee apps serve /mcp." });
        Object.assign(data.project, body);
        return send(200, data.project);
      }
      return send(404, { code: "NOT_FOUND", message: "Project not found" });
    }
    send(404, { error: "not_found" });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    data,
    received,
    device,
    registrations: () => registrations,
    close: () => new Promise((r) => server.close(r)),
  };
}

export const file = (path, text) => ({ path, content: Buffer.from(text).toString("base64"), executable: false });
