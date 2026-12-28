/**
 * The ready-to-deploy issuer worker, configured by env vars (wrangler.jsonc "vars", secrets for
 * the key):
 *
 *   ISSUER_URL                   required. The issuer's public URL, exactly as tokens carry it in `iss`.
 *   ISSUER_SIGNING_KEY           secret, required. Private ES256 JWK (`npx builduo issuer keygen`).
 *   ISSUER_SIGNING_KEY_PREVIOUS  secret, optional. The previous key, published for verification only.
 *   RESOURCES                    required. Comma-separated app URLs tokens may be issued for.
 *   ALLOWED_EMAILS               who may sign in (comma-separated); one of these two is required
 *   ALLOWED_EMAIL_DOMAINS        unless OPEN_SIGN_UP=true.
 *   OPEN_SIGN_UP                 optional. `true` lets any email address sign in.
 *   SCOPES                       optional. Extra scopes beyond `openid email offline_access mcp:tools`.
 *   CORS_ORIGINS                 optional. Browser origins allowed to call /oauth/token and /oauth/revoke.
 *   APP_NAME                     optional. Shown on the sign-in and consent pages.
 *   MAIL_FROM                    the sender address for sign-in links (with MAIL).
 *   ACCESS_TOKEN_TTL             optional. Seconds; default 3600.
 *   REFRESH_TOKEN_TTL            optional. Seconds; default 2592000 (30 days).
 *   DEV_LOG_LINKS                optional. `true` logs links instead of sending them; localhost ISSUER_URL only.
 *   GOOGLE_CLIENT_ID             optional, with GOOGLE_CLIENT_SECRET (a secret): also offer "Sign in with
 *   GOOGLE_CLIENT_SECRET         Google". Redirect URI: `<ISSUER_URL>/sign-in/google/callback`.
 *   DEMO_EMAIL                   optional, with DEMO_PASSWORD (a secret, 20+ characters): one account that
 *   DEMO_PASSWORD                signs in with a password, for app directory reviewers.
 *   ISSUER_DB                    D1 binding, the issuer's own database (migrations in this package).
 *   MAIL                         Cloudflare Email Sending binding (`send_email`).
 */
import { configProblem, optionsFromEnv, type IssuerEnv, type IssuerOptions } from './config.js';
import { createIssuer, isIssuerPath, type Issuer } from './issuer.js';
import { signingKeys, type Jwks } from './keys.js';
import { USER_ID_PATTERN } from './util.js';

export { isIssuerPath, ISSUER_PATHS } from './issuer.js';
export type { IssuerEnv } from './config.js';

const issuers = new WeakMap<object, Issuer>();

/** The issuer for this env (one per env object, so per isolate in a deployed worker). */
export function issuerFor(env: IssuerEnv, hooks: Partial<IssuerOptions> = {}): Issuer {
	const hit = Object.keys(hooks).length ? undefined : issuers.get(env);
	if (hit) return hit;
	const issuer = createIssuer(optionsFromEnv(env, hooks));
	if (!Object.keys(hooks).length) issuers.set(env, issuer);
	return issuer;
}

/**
 * The issuer's public keys straight from its env: what a gateway in the same worker passes as its
 * `jwks` option, so it never fetches its own JWKS over the network.
 */
export async function publicJwks(env: IssuerEnv): Promise<Jwks> {
	return (await signingKeys(env.ISSUER_SIGNING_KEY ?? '', env.ISSUER_SIGNING_KEY_PREVIOUS)).jwks;
}

/** A worker built on the issuer with hooks (`sendMail` for another mail provider, …). */
export function createIssuerWorker(hooks: Partial<IssuerOptions> = {}) {
	return {
		async fetch(request: Request, env: IssuerEnv): Promise<Response> {
			const problem = configProblem(env, hooks);
			if (problem) {
				console.error(`[issuer] not configured: ${problem}`);
				return new Response(JSON.stringify({ error: 'issuer_not_configured', error_description: problem }), {
					status: 500,
					headers: { 'Content-Type': 'application/json' },
				});
			}
			return issuerFor(env, hooks).fetch(request);
		},
	};
}

/**
 * For your own app, when someone deletes their account. A named entrypoint: only a service binding
 * with `"entrypoint": "accounts"` reaches it, never the internet.
 *
 *   DELETE /users/<id>   removes the person (see `removeUser`), 204
 */
export const accounts = {
	async fetch(request: Request, env: IssuerEnv): Promise<Response> {
		const id = /^\/users\/([^/]+)$/.exec(new URL(request.url).pathname)?.[1];
		if (request.method !== 'DELETE' || !id || !USER_ID_PATTERN.test(id)) return new Response(null, { status: 404 });
		await issuerFor(env).removeUser(id);
		return new Response(null, { status: 204 });
	},
};

const worker = createIssuerWorker();
export default worker;
