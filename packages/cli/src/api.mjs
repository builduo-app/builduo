/**
 * Builduo's CLI API (/api/v1) with the saved login. Refreshes the access token when it expires.
 */
import { readCredentials, saveCredentials } from "./config.mjs";
import { CliError } from "./errors.mjs";

const USER_AGENT = "builduo-cli/0.1";

export async function refreshIfNeeded(url, creds) {
  if (!creds?.accessToken) throw new CliError(`You're not logged in to ${url}. Run \`builduo login\`.`);
  if (!creds.expiresAt || Date.now() < creds.expiresAt - 60_000) return creds;
  if (!creds.refreshToken) throw new CliError("Your login expired. Run `builduo login` again.");
  const res = await fetch(creds.tokenEndpoint, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json", "User-Agent": USER_AGENT },
    body: new URLSearchParams({
      grant_type: "refresh_token",
      refresh_token: creds.refreshToken,
      client_id: creds.clientId,
      ...(creds.resource ? { resource: creds.resource } : {}),
    }),
  });
  if (!res.ok) throw new CliError("Your login expired or was revoked. Run `builduo login` again.");
  const body = await res.json();
  const next = {
    ...creds,
    accessToken: body.access_token,
    refreshToken: body.refresh_token ?? creds.refreshToken,
    expiresAt: body.expires_in ? Date.now() + body.expires_in * 1000 : null,
  };
  saveCredentials(url, next);
  return next;
}

export function client(url) {
  async function request(method, path, body, isForm = false) {
    const creds = await refreshIfNeeded(url, readCredentials(url));
    let res;
    try {
      res = await fetch(`${url}/api/v1${path}`, {
        method,
        headers: {
          Authorization: `Bearer ${creds.accessToken}`,
          Accept: "application/json",
          "User-Agent": USER_AGENT,
          ...(body !== undefined && !isForm ? { "Content-Type": "application/json" } : {}),
        },
        body: isForm ? body : body !== undefined ? JSON.stringify(body) : undefined,
      });
    } catch (err) {
      throw new CliError(`Can't reach Builduo at ${url}: ${err.cause?.code ?? err.message}`);
    }
    const text = await res.text();
    let data = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      // not JSON
    }
    if (res.status === 401) throw new CliError("Builduo didn't accept your login. Run `builduo login` again.");
    if (!res.ok) throw new CliError(data?.message || `Builduo answered ${res.status}`);
    return data;
  }
  return {
    get: (path) => request("GET", path),
    put: (path, body) => request("PUT", path, body),
    post: (path, body, method = "POST") => request(method, path, body),
    /** multipart/form-data (FormData) */
    upload: (path, form) => request("POST", path, form, true),
  };
}
