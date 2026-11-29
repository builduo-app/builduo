/**
 * Builduo-hosted sign-in for a frontend (D39): OAuth authorization code with PKCE (S256), the
 * frontend client's id from Builduo's Connect tab, and `resource` set to the app's URL so the
 * access token is for this app. Refresh tokens rotate on every use; sign-out revokes it.
 *
 * Tokens are kept in memory plus `storage` (sessionStorage in the browser). No cookies: the access
 * token goes in the Authorization header. Runs in the browser and in Node 20+.
 */

const b64url = (bytes) =>
  btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

async function pkcePair() {
  const verifier = b64url(crypto.getRandomValues(new Uint8Array(32)));
  const challenge = b64url(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
  return { verifier, challenge };
}

/**
 * @param {{ authorizationUrl: string, tokenUrl: string, clientId: string, redirectUri: string,
 *           resource: string, scope?: string, storage?: Storage, fetch?: typeof fetch }} config
 */
export function createAuth(config) {
  const storage = config.storage ?? globalThis.sessionStorage;
  const http = config.fetch ?? ((...a) => fetch(...a));
  const scope = config.scope ?? "mcp:tools";
  const revokeUrl = config.tokenUrl.replace(/\/token$/, "/revoke");
  let tokens = JSON.parse(storage.getItem("tokens") ?? "null");

  const save = (t) => {
    tokens = t ? { ...t, expiresAt: Date.now() + (t.expires_in ?? 3600) * 1000 } : null;
    if (tokens) storage.setItem("tokens", JSON.stringify(tokens));
    else storage.removeItem("tokens");
  };

  async function tokenRequest(form) {
    const res = await http(config.tokenUrl, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
      body: new URLSearchParams({ client_id: config.clientId, resource: config.resource, ...form }),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(body.error_description ?? body.error ?? `token endpoint answered ${res.status}`);
    return body;
  }

  return {
    /** The URL to send the person to. Remembers the PKCE verifier and state for `finish`. */
    async start() {
      const { verifier, challenge } = await pkcePair();
      const state = b64url(crypto.getRandomValues(new Uint8Array(16)));
      storage.setItem("pkce", JSON.stringify({ verifier, state }));
      const url = new URL(config.authorizationUrl);
      url.search = new URLSearchParams({
        response_type: "code",
        client_id: config.clientId,
        redirect_uri: config.redirectUri,
        code_challenge: challenge,
        code_challenge_method: "S256",
        resource: config.resource,
        scope,
        state,
      }).toString();
      return url.toString();
    },

    /** On the redirect page: trade `?code=` for tokens (checks `state`). */
    async finish(callbackUrl) {
      const params = new URL(callbackUrl).searchParams;
      const saved = JSON.parse(storage.getItem("pkce") ?? "null");
      storage.removeItem("pkce");
      if (params.get("error")) throw new Error(params.get("error_description") ?? params.get("error"));
      if (!saved || params.get("state") !== saved.state) throw new Error("Sign-in state doesn't match; start again");
      save(
        await tokenRequest({
          grant_type: "authorization_code",
          code: params.get("code") ?? "",
          redirect_uri: config.redirectUri,
          code_verifier: saved.verifier,
        }),
      );
    },

    /** A valid access token, refreshed (and rotated) when it is about to expire; null when signed out. */
    async token() {
      if (!tokens) return null;
      if (Date.now() < tokens.expiresAt - 30_000) return tokens.access_token;
      await this.refresh();
      return tokens?.access_token ?? null;
    },

    async refresh() {
      if (!tokens?.refresh_token) return save(null);
      try {
        save(await tokenRequest({ grant_type: "refresh_token", refresh_token: tokens.refresh_token }));
      } catch (err) {
        save(null);
        throw err;
      }
    },

    /** Revoke the refresh token at Builduo and forget everything. */
    async signOut() {
      const refresh = tokens?.refresh_token;
      save(null);
      if (!refresh) return;
      await http(revokeUrl, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ token: refresh, token_type_hint: "refresh_token", client_id: config.clientId }),
      });
    },

    get signedIn() {
      return !!tokens;
    },
  };
}
