/**
 * The local stand-in for the Builduo gateway used by `buildee dev`. Same header contract as the
 * real one, from @buildee/gateway-auth: strip Authorization, cookies and every incoming
 * X-Builduo-* header, then add the test user's identity signed with the dev secret.
 */
import crypto from "node:crypto";
import { GATEWAY_HEADER_PREFIX, signGatewayHeaders } from "@buildee/gateway-auth";

/** A stable pairwise-looking id for the test user. */
export function testUser({ email = "dev@localhost", name = "Dev User" } = {}) {
  const digest = crypto.createHash("sha256").update(`buildee-dev:${email}`).digest("hex");
  return { id: `ps_dev${digest.slice(0, 27)}`, email, name, scopes: ["mcp:tools"], clientId: "buildee-dev", tenant: "dev-tenant" };
}

export function signIdentity(identity, { secret, method, path, now }) {
  return signGatewayHeaders(identity, { secret, method, path, now });
}

const HOP_BY_HOP = new Set(["connection", "keep-alive", "proxy-authorization", "te", "trailer", "transfer-encoding", "upgrade", "host", "content-length"]);

/** Headers to forward: the client's, minus anything it could use to impersonate someone. */
export function forwardHeaders(incoming) {
  const out = {};
  for (const [name, value] of Object.entries(incoming)) {
    const n = name.toLowerCase();
    if (HOP_BY_HOP.has(n) || n === "authorization" || n === "cookie" || n.startsWith(GATEWAY_HEADER_PREFIX)) continue;
    if (value !== undefined) out[n] = Array.isArray(value) ? value.join(", ") : value;
  }
  return out;
}

export function isMcpPath(pathname, mcpPath) {
  return pathname === mcpPath || pathname.startsWith(`${mcpPath}/`);
}

/** The app's HTTP routes (D39): the dev gateway signs the test user there too, as on /mcp. */
export function isApiPath(pathname) {
  return pathname === "/api" || pathname.startsWith("/api/");
}

/** CORS for a loopback origin (a frontend on another local port); none for anything else. */
export function devCors(origin) {
  let host = "";
  try {
    host = new URL(origin ?? "").hostname;
  } catch {}
  if (!["localhost", "127.0.0.1", "[::1]"].includes(host)) return {};
  return {
    "access-control-allow-origin": origin,
    vary: "Origin",
    "access-control-allow-methods": "GET, POST, PUT, PATCH, DELETE",
    "access-control-allow-headers": "Authorization, Content-Type",
  };
}
