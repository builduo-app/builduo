/**
 * The local stand-in for the Builduo gateway used by `buildee dev`. Same header contract as the
 * real one (framework src/gateway-contract.ts): strip Authorization, cookies and every incoming
 * X-Builduo-* header, then add the test user's identity signed with the dev secret.
 */
import crypto from "node:crypto";

export const HEADERS = {
  userId: "x-builduo-user-id",
  email: "x-builduo-user-email",
  name: "x-builduo-user-name",
  scopes: "x-builduo-scopes",
  tenant: "x-builduo-tenant",
  clientId: "x-builduo-client-id",
  signature: "x-builduo-gateway-signature",
};

/** A stable pairwise-looking id for the test user. */
export function testUser({ email = "dev@localhost", name = "Dev User" } = {}) {
  const digest = crypto.createHash("sha256").update(`buildee-dev:${email}`).digest("hex");
  return { id: `ps_dev${digest.slice(0, 27)}`, email, name, scopes: ["mcp:tools"], clientId: "buildee-dev", tenant: "dev-tenant" };
}

export function signIdentity(identity, { secret, method, path, now = Date.now() }) {
  const t = Math.floor(now / 1000);
  const h = {
    userId: identity.id,
    email: identity.email,
    name: encodeURIComponent(identity.name),
    scopes: identity.scopes.join(" "),
    tenant: identity.tenant,
    clientId: identity.clientId,
  };
  const message = ["v1", String(t), method.toUpperCase(), path, h.userId, h.email, h.name, h.scopes, h.tenant, h.clientId].join("\n");
  const mac = crypto.createHmac("sha256", secret).update(message).digest("hex");
  return {
    [HEADERS.userId]: h.userId,
    [HEADERS.email]: h.email,
    [HEADERS.name]: h.name,
    [HEADERS.scopes]: h.scopes,
    [HEADERS.tenant]: h.tenant,
    [HEADERS.clientId]: h.clientId,
    [HEADERS.signature]: `t=${t},v1=${mac}`,
  };
}

const HOP_BY_HOP = new Set(["connection", "keep-alive", "proxy-authorization", "te", "trailer", "transfer-encoding", "upgrade", "host", "content-length"]);

/** Headers to forward: the client's, minus anything it could use to impersonate someone. */
export function forwardHeaders(incoming) {
  const out = {};
  for (const [name, value] of Object.entries(incoming)) {
    const n = name.toLowerCase();
    if (HOP_BY_HOP.has(n) || n === "authorization" || n === "cookie" || n.startsWith("x-builduo-")) continue;
    if (value !== undefined) out[n] = Array.isArray(value) ? value.join(", ") : value;
  }
  return out;
}

export function isMcpPath(pathname, mcpPath) {
  return pathname === mcpPath || pathname.startsWith(`${mcpPath}/`);
}
