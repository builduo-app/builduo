/**
 * builduo issuer keygen | users | revoke <email>: administer a self-hosted @builduo/issuer. The
 * commands talk to its D1 database through `wrangler d1 execute --remote`, using the database
 * recorded in builduo.self-host.json.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { CliError } from "./errors.mjs";
import { STATE_FILE } from "./self-host.mjs";
import { wrangler } from "./wrangler.mjs";

const BASE32 = "abcdefghijklmnopqrstuvwxyz234567";
const newUserId = () => `usr_${[...crypto.randomBytes(26)].map((b) => BASE32[b & 31]).join("")}`;

/** A new private ES256 JWK for ISSUER_SIGNING_KEY. */
export async function keygen(log = console.log) {
  const pair = await crypto.webcrypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  const jwk = await crypto.webcrypto.subtle.exportKey("jwk", pair.privateKey);
  log(JSON.stringify({ kty: jwk.kty, crv: jwk.crv, x: jwk.x, y: jwk.y, d: jwk.d }));
}

function issuerDb(dir) {
  const p = path.join(dir, STATE_FILE);
  const state = fs.existsSync(p) ? JSON.parse(fs.readFileSync(p, "utf8")) : null;
  if (!state?.issuer?.database) throw new CliError(`No self-hosted issuer recorded here (${STATE_FILE}). Run \`builduo self-host --auth issuer\` first.`);
  return { database: state.issuer.database, config: state.layout === "separate" ? "issuer/wrangler.jsonc" : undefined };
}

function execute(dir, sql) {
  const { database, config } = issuerDb(dir);
  const out = wrangler(dir, ["d1", "execute", database, "--remote", "--json", "--command", sql], { config }).stdout;
  try {
    const parsed = JSON.parse(out);
    return (Array.isArray(parsed) ? parsed : [parsed]).flatMap((r) => r.results ?? []);
  } catch {
    throw new CliError(`Couldn't read \`wrangler d1 execute\`'s answer:\n${out.slice(-800)}`);
  }
}

const date = (s) => (s ? new Date(s * 1000).toISOString().slice(0, 10) : "");

export const USERS_SQL =
  "SELECT u.id, u.email, u.created_at, u.blocked_at, (SELECT COUNT(*) FROM grants g WHERE g.user_id = u.id AND g.revoked_at IS NULL) AS clients FROM users u ORDER BY u.created_at";

export function users(dir, log = console.log) {
  const rows = execute(dir, USERS_SQL);
  if (!rows.length) return log("No one has signed in yet."), rows;
  log(["email", "id", "since", "clients", "status"].join("\t"));
  for (const r of rows) log([r.email, r.id, date(r.created_at), r.clients, r.blocked_at ? `blocked ${date(r.blocked_at)}` : "active"].join("\t"));
  return rows;
}

const EMAIL = /^[^\s@'"\;]+@[^\s@'"\;]+\.[^\s@'"\;]+$/;

/**
 * The statements that block `email`: blocked (created blocked if they never signed in, so they
 * can't later), sessions and refresh tokens deleted, grants revoked. Null for an invalid address.
 */
export function revokeStatements(email) {
  const e = String(email ?? "").trim().toLowerCase();
  if (!EMAIL.test(e)) return null;
  // d1 execute takes no parameters: the address is validated above (no quotes, no semicolons)
  const q = `'${e}'`;
  const user = `(SELECT id FROM users WHERE email = ${q})`;
  return [
    `INSERT INTO users (id, email, created_at, blocked_at) VALUES ('${newUserId()}', ${q}, unixepoch(), unixepoch()) ON CONFLICT(email) DO UPDATE SET blocked_at = unixepoch()`,
    `DELETE FROM sessions WHERE user_id = ${user}`,
    `DELETE FROM refresh_tokens WHERE grant_id IN (SELECT id FROM grants WHERE user_id = ${user})`,
    `UPDATE grants SET revoked_at = unixepoch() WHERE revoked_at IS NULL AND user_id = ${user}`,
  ];
}

export function revoke(dir, email, log = console.log) {
  const statements = revokeStatements(email);
  if (!statements) throw new CliError("Usage: builduo issuer revoke <email>");
  const e = String(email).trim().toLowerCase();
  execute(dir, statements.join("; "));
  log(`${e} is blocked: their sessions and refresh tokens are gone, and they can't sign in again.`);
  log("Access tokens already issued keep working until they expire (an hour at most). For an instant cut-off, take them off the gateway's ALLOWED_EMAILS / ALLOWED_EMAIL_DOMAINS too.");
}
