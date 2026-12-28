/**
 * @builduo/issuer's request handling: OpenID discovery, JWKS, dynamic client registration,
 * authorization code + PKCE with email-link sign-in and consent, token and revocation endpoints.
 *
 * Paths (all at the root of the issuer URL; `ISSUER_PATHS` lists them for single-worker routing):
 *
 *   GET  /.well-known/openid-configuration, /.well-known/oauth-authorization-server
 *   GET  /.well-known/jwks.json
 *   POST /oauth/register                    RFC 7591, public clients only
 *   GET  /oauth/authorize, POST (consent)   code + PKCE S256, RFC 8707 resource
 *   POST /oauth/token                       authorization_code, refresh_token (rotated)
 *   POST /oauth/revoke                      RFC 7009
 *   GET/POST /sign-in, GET /sign-in/verify  email link bound to the asking browser
 *   POST /sign-in/google, GET /sign-in/google/callback   when a Google client is configured
 *   POST /sign-in/password                  the demo account, when one is configured
 *   GET  /sign-out
 */
import { clientStore, redirectMatches, RegistrationError, type Client } from './clients.js';
import { BASE_SCOPES, optionsProblem, type IssuerOptions } from './config.js';
import { googleAuthorizeUrl, googleIdentity } from './google.js';
import { signingKeys, signJwt, type Jwks } from './keys.js';
import { cspHeader, defaultPages, respond } from './pages.js';
import { newUserId, randomToken, safeEqual, sha256, b64url, trimSlash } from './util.js';

export const ISSUER_PATHS = ['/.well-known/openid-configuration', '/.well-known/oauth-authorization-server', '/.well-known/jwks.json', '/oauth/*', '/sign-in', '/sign-in/*', '/sign-out'];

/** Whether the issuer answers `pathname` (the single-worker layout routes these to it). */
export function isIssuerPath(pathname: string): boolean {
	return ISSUER_PATHS.some((p) => (p.endsWith('/*') ? pathname.startsWith(p.slice(0, -1)) || pathname === p.slice(0, -2) : pathname === p));
}

const AUTH_REQUEST_TTL_S = 30 * 60;
const CODE_TTL_S = 60;
const LINK_TTL_S = 15 * 60;
const GOOGLE_TTL_S = 15 * 60;
const SESSION_TTL_S = 30 * 24 * 3600;
export const LIMIT_PER_EMAIL = 5;
export const LIMIT_PER_IP = 20;
const LIMIT_REGISTER_PER_IP = 20;
export const LIMIT_PASSWORD_PER_IP = 10;
const MAX_FORM_BYTES = 16 * 1024;

const SESSION_COOKIE = 'issuer_session';
const BROWSER_COOKIE = 'issuer_browser';

interface AuthRequest {
	id: string;
	client_id: string;
	redirect_uri: string;
	code_challenge: string;
	scope: string;
	resource: string;
	state: string | null;
	nonce: string | null;
}

interface SessionUser {
	userId: string;
	email: string;
	csrf: string;
	idHash: string;
}

function json(status: number, body: unknown, headers: Record<string, string> = {}) {
	return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...headers } });
}

function oauthError(status: number, error: string, description: string, headers: Record<string, string> = {}) {
	return json(status, { error, error_description: description }, headers);
}

function cookies(request: Request): Map<string, string> {
	const out = new Map<string, string>();
	for (const part of (request.headers.get('cookie') ?? '').split(';')) {
		const i = part.indexOf('=');
		if (i > 0) out.set(part.slice(0, i).trim(), part.slice(i + 1).trim());
	}
	return out;
}

async function readForm(request: Request): Promise<URLSearchParams | null> {
	const text = await request.text();
	if (text.length > MAX_FORM_BYTES) return null;
	return new URLSearchParams(text);
}

const PKCE_VERIFIER = /^[A-Za-z0-9\-._~]{43,128}$/;
const PKCE_CHALLENGE = /^[A-Za-z0-9_-]{43}$/;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function createIssuer(options: IssuerOptions) {
	const problem = optionsProblem(options);
	const issuer = trimSlash(options.issuerUrl);
	const now = () => Math.floor((options.now?.() ?? Date.now()) / 1000);
	const secure = issuer.startsWith('https:');
	const resources = options.resources.map(trimSlash);
	const supportedScopes = [...new Set([...BASE_SCOPES, ...(options.scopes ?? [])])];
	const appName = options.appName || (resources[0] ? new URL(resources[0]).host : 'this app');
	const accessTtl = options.accessTokenTtl ?? 3600;
	const refreshTtl = options.refreshTokenTtl ?? 30 * 24 * 3600;
	const db = options.db;
	const demoEmail = options.demoAccount?.email.toLowerCase();
	const clients = clientStore(db, now, options.fetchClientMetadata ?? ((url, init) => fetch(url, init)));
	const keys = () => signingKeys(options.signingKey, options.previousSigningKey);

	const cookie = (name: string, value: string, maxAge: number) =>
		`${name}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure ? '; Secure' : ''}`;

	function corsFor(request: Request): Record<string, string> {
		const origin = request.headers.get('origin');
		if (!origin || !(options.corsOrigins ?? []).includes(origin)) return {};
		return { 'Access-Control-Allow-Origin': origin, 'Access-Control-Allow-Methods': 'POST', 'Access-Control-Allow-Headers': 'Content-Type', Vary: 'Origin' };
	}

	function grantedScopes(requested: string | null): string {
		const asked = (requested ?? '').split(' ').filter(Boolean);
		const granted = asked.filter((s) => supportedScopes.includes(s));
		return (granted.length ? [...new Set(granted)] : ['mcp:tools']).join(' ');
	}

	function resolveResource(value: string | null): string | null {
		if (!value) return resources.length === 1 ? resources[0] : null;
		const v = trimSlash(value);
		return resources.includes(v) ? v : null;
	}

	/** Count one hit on `key` this hour; true when it is over `limit`. */
	async function overLimit(key: string, limit: number): Promise<boolean> {
		const window = Math.floor(now() / 3600);
		const row = await db
			.prepare('INSERT INTO rate_limits (key, window, count) VALUES (?, ?, 1) ON CONFLICT(key, window) DO UPDATE SET count = count + 1 RETURNING count')
			.bind(key, window)
			.first<{ count: number }>();
		return (row?.count ?? 0) > limit;
	}

	function emailAllowed(email: string): boolean {
		if (options.openSignUp || email === demoEmail) return true;
		const domain = email.slice(email.lastIndexOf('@') + 1);
		return (options.allowedEmails ?? []).includes(email) || (options.allowedEmailDomains ?? []).includes(domain);
	}

	async function currentSession(request: Request): Promise<SessionUser | null> {
		const id = cookies(request).get(SESSION_COOKIE);
		if (!id) return null;
		const idHash = await sha256(id);
		const row = await db
			.prepare(
				'SELECT s.user_id, s.csrf, u.email FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.id_hash = ? AND s.expires_at > ? AND u.blocked_at IS NULL',
			)
			.bind(idHash, now())
			.first<{ user_id: string; csrf: string; email: string }>();
		return row ? { userId: row.user_id, email: row.email, csrf: row.csrf, idHash } : null;
	}

	function redirectTo(location: string, headers: Record<string, string> = {}) {
		return new Response(null, { status: 302, headers: { Location: location, 'Cache-Control': 'no-store', ...headers } });
	}

	/** Back to the client with an error (RFC 6749 §4.1.2.1, with `iss` per RFC 9207). */
	function clientError(redirectUri: string, state: string | null, error: string, description: string) {
		const url = new URL(redirectUri);
		url.searchParams.set('error', error);
		url.searchParams.set('error_description', description);
		if (state) url.searchParams.set('state', state);
		url.searchParams.set('iss', issuer);
		return redirectTo(url.toString());
	}

	const pages = { ...defaultPages, ...options.pages };
	const csp = cspHeader(options.csp);
	const googleRedirectUri = `${issuer}/sign-in/google/callback`;
	const signInPage = (v: { requestId: string | null; csrf: string; email?: string; error?: string }) => pages.signIn({ appName, google: !!options.google, ...v });
	const html = (body: string, status = 200, headers: HeadersInit = {}) => respond(body, status, headers, csp);
	const messagePage = (title: string, message: string, status = 200, headers?: HeadersInit) => html(pages.message({ appName, title, message }), status, headers);
	const errorPage = (title: string, message: string, status = 400) => messagePage(title, message, status);

	// ── Discovery and keys ──────────────────────────────────────────

	function metadata() {
		return json(
			200,
			{
				issuer,
				authorization_endpoint: `${issuer}/oauth/authorize`,
				token_endpoint: `${issuer}/oauth/token`,
				registration_endpoint: `${issuer}/oauth/register`,
				revocation_endpoint: `${issuer}/oauth/revoke`,
				jwks_uri: `${issuer}/.well-known/jwks.json`,
				response_types_supported: ['code'],
				response_modes_supported: ['query'],
				grant_types_supported: ['authorization_code', 'refresh_token'],
				code_challenge_methods_supported: ['S256'],
				token_endpoint_auth_methods_supported: ['none'],
				revocation_endpoint_auth_methods_supported: ['none'],
				scopes_supported: supportedScopes,
				subject_types_supported: ['public'],
				id_token_signing_alg_values_supported: ['ES256'],
				claims_supported: ['sub', 'email', 'email_verified'],
				client_id_metadata_document_supported: true,
				authorization_response_iss_parameter_supported: true,
			},
			{ 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'public, max-age=300' },
		);
	}

	async function jwks() {
		return json(200, (await keys()).jwks, { 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'public, max-age=300' });
	}

	// ── Registration ────────────────────────────────────────────────

	async function register(request: Request) {
		if (await overLimit(`register:${clientIp(request)}`, LIMIT_REGISTER_PER_IP)) {
			return oauthError(429, 'too_many_requests', 'Too many registrations from this address; try again later', { 'Retry-After': '3600' });
		}
		const text = await request.text();
		let body: Record<string, unknown>;
		try {
			if (text.length > MAX_FORM_BYTES) throw new Error();
			body = JSON.parse(text) as Record<string, unknown>;
			if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error();
		} catch {
			return oauthError(400, 'invalid_client_metadata', 'The registration must be a JSON object');
		}
		try {
			const c = await clients.register(body);
			return json(201, {
				client_id: c.id,
				client_id_issued_at: c.issuedAt,
				...(c.name ? { client_name: c.name } : {}),
				redirect_uris: c.redirectUris,
				grant_types: ['authorization_code', 'refresh_token'],
				response_types: ['code'],
				token_endpoint_auth_method: 'none',
			});
		} catch (err) {
			if (err instanceof RegistrationError) return oauthError(400, err.code, err.message);
			throw err;
		}
	}

	// ── Authorize ───────────────────────────────────────────────────

	async function loadRequest(id: string): Promise<AuthRequest | null> {
		return db
			.prepare('SELECT id, client_id, redirect_uri, code_challenge, scope, resource, state, nonce FROM auth_requests WHERE id = ? AND expires_at > ?')
			.bind(id, now())
			.first<AuthRequest>();
	}

	async function authorize(request: Request, url: URL) {
		const resumeId = url.searchParams.get('request');
		let req: AuthRequest | null;
		let client: Client | null;
		if (resumeId) {
			req = await loadRequest(resumeId);
			if (!req) return errorPage('This sign-in has expired', 'Start again from the application you were connecting.');
			client = await clients.resolve(req.client_id);
			if (!client) return errorPage('Unknown application', 'This application is no longer registered. Start again from it.');
		} else {
			const p = url.searchParams;
			const clientId = p.get('client_id');
			const redirectUri = p.get('redirect_uri');
			if (!clientId) return errorPage('Invalid request', 'The application sent no client_id.');
			client = await clients.resolve(clientId);
			if (!client) return errorPage('Unknown application', 'This application is not registered with this sign-in service.');
			// Without a matching redirect URI the error can't safely go back to the client
			if (!redirectUri || !redirectMatches(client.redirectUris, redirectUri)) {
				return errorPage('Invalid request', "The application's redirect address isn't one it registered.");
			}
			const state = p.get('state');
			if (p.get('response_type') !== 'code') return clientError(redirectUri, state, 'unsupported_response_type', 'Only response_type=code is supported');
			const challenge = p.get('code_challenge');
			if (!challenge || p.get('code_challenge_method') !== 'S256' || !PKCE_CHALLENGE.test(challenge)) {
				return clientError(redirectUri, state, 'invalid_request', 'PKCE with code_challenge_method=S256 is required');
			}
			const resource = resolveResource(p.get('resource'));
			if (!resource) return clientError(redirectUri, state, 'invalid_target', 'resource must be one of the apps this issuer serves');
			req = {
				id: randomToken(16),
				client_id: client.id,
				redirect_uri: redirectUri,
				code_challenge: challenge,
				scope: grantedScopes(p.get('scope')),
				resource,
				state,
				nonce: p.get('nonce'),
			};
			const t = now();
			await db
				.prepare(
					'INSERT INTO auth_requests (id, client_id, redirect_uri, code_challenge, scope, resource, state, nonce, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
				)
				.bind(req.id, req.client_id, req.redirect_uri, req.code_challenge, req.scope, req.resource, req.state, req.nonce, t, t + AUTH_REQUEST_TTL_S)
				.run();
		}

		const session = await currentSession(request);
		if (!session) return redirectTo(`/sign-in?request=${encodeURIComponent(req.id)}`);

		const consent = await db
			.prepare('SELECT scope FROM consents WHERE user_id = ? AND client_id = ? AND resource = ?')
			.bind(session.userId, client.id, req.resource)
			.first<{ scope: string }>();
		const consented = new Set((consent?.scope ?? '').split(' ').filter(Boolean));
		if (consent && req.scope.split(' ').every((s) => consented.has(s))) return issueCode(req, session.userId);

		return html(
			pages.consent({
				appName,
				clientName: client.name,
				clientKind: client.kind,
				clientId: client.id,
				redirectHost: new URL(req.redirect_uri).host || req.redirect_uri,
				resource: req.resource,
				scopes: req.scope.split(' '),
				email: session.email,
				requestId: req.id,
				csrf: session.csrf,
			}),
		);
	}

	async function decide(request: Request) {
		const form = await readForm(request);
		const session = await currentSession(request);
		if (!form || !session) return errorPage('Signed out', 'Your session ended. Start again from the application you were connecting.');
		if (!safeEqual(form.get('csrf') ?? '', session.csrf)) return errorPage('Invalid request', 'This form expired. Start again from the application.', 403);
		const req = await loadRequest(form.get('request') ?? '');
		if (!req) return errorPage('This sign-in has expired', 'Start again from the application you were connecting.');
		if (form.get('decision') !== 'allow') {
			await db.prepare('DELETE FROM auth_requests WHERE id = ?').bind(req.id).run();
			return clientError(req.redirect_uri, req.state, 'access_denied', 'The person denied access');
		}
		const prior = await db
			.prepare('SELECT scope FROM consents WHERE user_id = ? AND client_id = ? AND resource = ?')
			.bind(session.userId, req.client_id, req.resource)
			.first<{ scope: string }>();
		const scope = [...new Set([...(prior?.scope ?? '').split(' ').filter(Boolean), ...req.scope.split(' ')])].join(' ');
		await db
			.prepare(
				'INSERT INTO consents (user_id, client_id, resource, scope, granted_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(user_id, client_id, resource) DO UPDATE SET scope = excluded.scope, granted_at = excluded.granted_at',
			)
			.bind(session.userId, req.client_id, req.resource, scope, now())
			.run();
		return issueCode(req, session.userId);
	}

	async function issueCode(req: AuthRequest, userId: string) {
		const code = randomToken();
		const t = now();
		await db.batch([
			db
				.prepare(
					'INSERT INTO authorization_codes (code_hash, client_id, user_id, redirect_uri, code_challenge, scope, resource, nonce, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
				)
				.bind(await sha256(code), req.client_id, userId, req.redirect_uri, req.code_challenge, req.scope, req.resource, req.nonce, t, t + CODE_TTL_S),
			db.prepare('DELETE FROM auth_requests WHERE id = ? OR expires_at <= ?').bind(req.id, t),
		]);
		const url = new URL(req.redirect_uri);
		url.searchParams.set('code', code);
		if (req.state) url.searchParams.set('state', req.state);
		url.searchParams.set('iss', issuer);
		return redirectTo(url.toString());
	}

	// ── Sign-in ─────────────────────────────────────────────────────

	function clientIp(request: Request) {
		return request.headers.get('cf-connecting-ip') ?? 'unknown';
	}

	/** The browser's sign-in cookie, created if missing: what a link is bound to, and the form's CSRF value. */
	function browserId(request: Request): { id: string; setCookie?: string } {
		const existing = cookies(request).get(BROWSER_COOKIE);
		if (existing && /^[A-Za-z0-9_-]{43}$/.test(existing)) return { id: existing };
		const id = randomToken();
		return { id, setCookie: cookie(BROWSER_COOKIE, id, SESSION_TTL_S) };
	}

	function signInForm(request: Request, url: URL) {
		const browser = browserId(request);
		return html(signInPage({ requestId: url.searchParams.get('request'), csrf: browser.id }), 200, browser.setCookie ? { 'Set-Cookie': browser.setCookie } : {});
	}

	async function sendLink(request: Request) {
		const form = await readForm(request);
		const browser = cookies(request).get(BROWSER_COOKIE);
		if (!form) return errorPage('Invalid request', 'The form was too large.');
		// The form's value must match this browser's cookie: a cross-site post can't send it
		if (!browser || !safeEqual(form.get('csrf') ?? '', browser)) {
			return errorPage('Cookies needed', 'Your browser didn\'t keep the sign-in cookie. Allow cookies for this site, then start again.', 403);
		}
		const requestId = form.get('request') || null;
		const email = (form.get('email') ?? '').trim().toLowerCase();
		if (!EMAIL.test(email) || email.length > 254) {
			return html(signInPage({ requestId, csrf: browser, email, error: 'Enter a valid email address.' }), 400);
		}
		if (email === demoEmail) return html(pages.password({ appName, email, requestId, csrf: browser }));
		// Counted for every address, allowed or not, so the limits say nothing about who has access
		const limited = (await overLimit(`ip:${clientIp(request)}`, LIMIT_PER_IP)) || (await overLimit(`email:${email}`, LIMIT_PER_EMAIL));
		if (limited) return errorPage('Please wait', 'Too many sign-in links were requested. Wait a while, then try again.', 429);

		const blocked = await db.prepare('SELECT 1 AS x FROM users WHERE email = ? AND blocked_at IS NOT NULL').bind(email).first();
		if (emailAllowed(email) && !blocked) {
			const token = randomToken();
			const t = now();
			await db
				.prepare('INSERT INTO login_links (token_hash, email, request_id, browser_hash, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)')
				.bind(await sha256(token), email, requestId, await sha256(browser), t, t + LINK_TTL_S)
				.run();
			const link = `${issuer}/sign-in/verify?token=${token}`;
			try {
				if (options.devLogLinks) console.log(`[issuer] sign-in link for ${email}: ${link}`);
				else await options.sendMail!({ to: email, from: options.mailFrom!, ...pages.mail({ appName, link }), link });
			} catch (err) {
				// Shown the same page either way: an error here would say the address has access
				console.error(`[issuer] sending the sign-in link failed: ${(err as Error).message}`);
			}
		}
		return html(pages.checkInbox({ appName, email }));
	}

	/** The demo account's password, typed on the page that follows its address. */
	async function checkPassword(request: Request) {
		const form = await readForm(request);
		const browser = cookies(request).get(BROWSER_COOKIE);
		if (!form) return errorPage('Invalid request', 'The form was too large.');
		if (!browser || !safeEqual(form.get('csrf') ?? '', browser)) {
			return errorPage('Cookies needed', 'Your browser didn\'t keep the sign-in cookie. Allow cookies for this site, then start again.', 403);
		}
		if (await overLimit(`password:${clientIp(request)}`, LIMIT_PASSWORD_PER_IP)) return errorPage('Please wait', 'Too many passwords were tried. Wait an hour, then try again.', 429);
		const requestId = form.get('request') || null;
		const { email, password } = options.demoAccount!;
		// Hashed first, so the comparison doesn't show the password's length
		if (!safeEqual(await sha256((form.get('password') ?? '').trim()), await sha256(password))) {
			return html(pages.password({ appName, email: email.toLowerCase(), requestId, csrf: browser, error: 'That password is not right.' }), 401);
		}
		return startSession(email.toLowerCase(), requestId);
	}

	async function verify(request: Request, url: URL) {
		const token = url.searchParams.get('token') ?? '';
		const tokenHash = await sha256(token);
		const link = await db
			.prepare('SELECT email, request_id, browser_hash, expires_at, used_at FROM login_links WHERE token_hash = ?')
			.bind(tokenHash)
			.first<{ email: string; request_id: string | null; browser_hash: string; expires_at: number; used_at: number | null }>();
		const t = now();
		if (!link || link.used_at !== null || link.expires_at <= t) {
			return errorPage('This link has expired', 'Sign-in links work once, for 15 minutes. Request a new one.', 410);
		}
		// Only the browser that asked: a forwarded or scanned link doesn't sign anyone in (and isn't used up)
		const browser = cookies(request).get(BROWSER_COOKIE);
		if (!browser || !safeEqual(await sha256(browser), link.browser_hash)) {
			return errorPage('Open the link in the same browser', 'This link only works in the browser where you asked for it. Open it there, or request a new link here.', 403);
		}
		const consumed = await db.prepare('UPDATE login_links SET used_at = ? WHERE token_hash = ? AND used_at IS NULL').bind(t, tokenHash).run();
		if (consumed.meta.changes !== 1) return errorPage('This link has expired', 'Sign-in links work once, for 15 minutes. Request a new one.', 410);

		return startSession(link.email, link.request_id);
	}

	/** Sign in whoever proved they control `email`, and carry on with the request that asked. */
	async function startSession(email: string, requestId: string | null) {
		const t = now();
		// Checked last: the allowlist may have changed since a link was sent
		if (!emailAllowed(email)) return errorPage('No access', `${email} may not sign in to ${appName}.`, 403);
		await db.prepare('INSERT INTO users (id, email, created_at) VALUES (?, ?, ?) ON CONFLICT(email) DO NOTHING').bind(newUserId(), email, t).run();
		const user = await db.prepare('SELECT id, blocked_at FROM users WHERE email = ?').bind(email).first<{ id: string; blocked_at: number | null }>();
		if (!user || user.blocked_at !== null) return errorPage('No access', `${email} may not sign in to ${appName}.`, 403);

		const sessionId = randomToken();
		await db
			.prepare('INSERT INTO sessions (id_hash, user_id, csrf, created_at, expires_at) VALUES (?, ?, ?, ?, ?)')
			.bind(await sha256(sessionId), user.id, randomToken(), t, t + SESSION_TTL_S)
			.run();
		const setCookie = cookie(SESSION_COOKIE, sessionId, SESSION_TTL_S);
		if (requestId) return redirectTo(`/oauth/authorize?request=${encodeURIComponent(requestId)}`, { 'Set-Cookie': setCookie });
		return messagePage("You're signed in", 'You can close this tab and go back to your application.', 200, { 'Set-Cookie': setCookie });
	}

	async function startGoogle(request: Request) {
		const form = await readForm(request);
		const browser = cookies(request).get(BROWSER_COOKIE);
		if (!form) return errorPage('Invalid request', 'The form was too large.');
		if (!browser || !safeEqual(form.get('csrf') ?? '', browser)) {
			return errorPage('Cookies needed', 'Your browser didn\'t keep the sign-in cookie. Allow cookies for this site, then start again.', 403);
		}
		if (await overLimit(`google:${clientIp(request)}`, LIMIT_PER_IP)) return errorPage('Please wait', 'Too many sign-ins were started. Wait a while, then try again.', 429);
		const [state, nonce, verifier] = [randomToken(), randomToken(), randomToken()];
		const t = now();
		await db.batch([
			db.prepare('DELETE FROM google_sign_ins WHERE expires_at <= ?').bind(t),
			db
				.prepare('INSERT INTO google_sign_ins (state_hash, browser_hash, request_id, code_verifier, nonce, expires_at) VALUES (?, ?, ?, ?, ?, ?)')
				.bind(await sha256(state), await sha256(browser), form.get('request') || null, verifier, nonce, t + GOOGLE_TTL_S),
		]);
		return redirectTo(await googleAuthorizeUrl(options.google!, { redirectUri: googleRedirectUri, state, nonce, verifier }));
	}

	async function finishGoogle(request: Request, url: URL) {
		const browser = cookies(request).get(BROWSER_COOKIE);
		// Taken out as it is read, so an answer works once; and only in the browser that asked,
		// or someone could sign another person in to an account of their own
		const pending = await db
			.prepare('DELETE FROM google_sign_ins WHERE state_hash = ? AND browser_hash = ? AND expires_at > ? RETURNING request_id, code_verifier, nonce')
			.bind(await sha256(url.searchParams.get('state') ?? ''), await sha256(browser ?? ''), now())
			.first<{ request_id: string | null; code_verifier: string; nonce: string }>();
		if (!pending) return errorPage('This sign-in has expired', 'Start again from the application you were connecting.');
		const code = url.searchParams.get('code');
		// Cancelled at Google: back to the form, where the email link still works
		if (!code) return redirectTo(`/sign-in${pending.request_id ? `?request=${encodeURIComponent(pending.request_id)}` : ''}`);
		const identity = await googleIdentity(
			options.google!,
			{ code, redirectUri: googleRedirectUri, verifier: pending.code_verifier, nonce: pending.nonce, now: now() },
			options.googleFetch,
		);
		if ('email' in identity) return startSession(identity.email, pending.request_id);
		if (identity.problem === 'unverified') {
			return errorPage('Use an email link instead', "Google can't confirm that this address is still yours, because Google doesn't host it. Go back and sign in with an email link.", 403);
		}
		console.error(`[issuer] Google sign-in failed: ${identity.detail}`);
		return errorPage("Google sign-in didn't work", 'Go back and try again, or sign in with an email link.', 502);
	}

	/** Where to go after signing out: only pages of the apps this issuer signs people in to. */
	function returnAddress(wanted: string | null): string | null {
		let to: URL;
		try {
			to = new URL(wanted ?? '');
		} catch {
			return null;
		}
		return [...options.resources, ...(options.corsOrigins ?? [])].some((app) => new URL(app).origin === to.origin) ? to.href : null;
	}

	async function signOut(request: Request) {
		const session = await currentSession(request);
		if (session) await db.prepare('DELETE FROM sessions WHERE id_hash = ?').bind(session.idHash).run();
		const back = returnAddress(new URL(request.url).searchParams.get('post_logout_redirect_uri'));
		if (back) return redirectTo(back, { 'Set-Cookie': cookie(SESSION_COOKIE, '', 0) });
		return messagePage('Signed out', `You're signed out of ${appName} in this browser.`, 200, { 'Set-Cookie': cookie(SESSION_COOKIE, '', 0) });
	}

	// ── Tokens ──────────────────────────────────────────────────────

	async function tokensFor(grant: { id: string; user_id: string; client_id: string; resource: string; scope: string }, nonce: string | null) {
		const user = await db.prepare('SELECT email FROM users WHERE id = ?').bind(grant.user_id).first<{ email: string }>();
		const k = await keys();
		const t = now();
		const scopes = grant.scope.split(' ');
		const access = await signJwt(
			k,
			{
				iss: issuer,
				aud: grant.resource,
				sub: grant.user_id,
				email: user?.email,
				email_verified: true,
				scope: grant.scope,
				client_id: grant.client_id,
				iat: t,
				exp: t + accessTtl,
				jti: randomToken(16),
			},
			'at+jwt',
		);
		const refresh = randomToken();
		await db
			.prepare('INSERT INTO refresh_tokens (token_hash, grant_id, created_at, expires_at) VALUES (?, ?, ?, ?)')
			.bind(await sha256(refresh), grant.id, t, t + refreshTtl)
			.run();
		const body: Record<string, unknown> = { access_token: access, token_type: 'Bearer', expires_in: accessTtl, refresh_token: refresh, scope: grant.scope };
		if (scopes.includes('openid')) {
			body.id_token = await signJwt(k, {
				iss: issuer,
				aud: grant.client_id,
				sub: grant.user_id,
				...(scopes.includes('email') ? { email: user?.email, email_verified: true } : {}),
				...(nonce ? { nonce } : {}),
				iat: t,
				exp: t + accessTtl,
			});
		}
		await clients.touch(grant.client_id);
		return body;
	}

	async function revokeGrant(grantId: string) {
		await db.prepare('UPDATE grants SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL').bind(now(), grantId).run();
	}

	async function token(request: Request) {
		const cors = corsFor(request);
		const fail = (status: number, error: string, description: string) => oauthError(status, error, description, cors);
		const form = await readForm(request);
		if (!form) return fail(400, 'invalid_request', 'The request body is too large');
		if (form.get('client_secret') || request.headers.get('authorization')) {
			return fail(401, 'invalid_client', 'Only public clients are supported: send client_id without a secret');
		}
		const clientId = form.get('client_id');
		if (!clientId) return fail(400, 'invalid_request', 'client_id is required');
		const grantType = form.get('grant_type');

		if (grantType === 'authorization_code') {
			const codeHash = await sha256(form.get('code') ?? '');
			const code = await db
				.prepare('SELECT client_id, user_id, redirect_uri, code_challenge, scope, resource, nonce, expires_at, consumed_at, grant_id FROM authorization_codes WHERE code_hash = ?')
				.bind(codeHash)
				.first<{ client_id: string; user_id: string; redirect_uri: string; code_challenge: string; scope: string; resource: string; nonce: string | null; expires_at: number; consumed_at: number | null; grant_id: string | null }>();
			if (!code) return fail(400, 'invalid_grant', 'Unknown authorization code');
			if (code.consumed_at !== null) {
				// A replayed code: whatever it produced may be in the wrong hands (RFC 6749 §4.1.2)
				if (code.grant_id) await revokeGrant(code.grant_id);
				return fail(400, 'invalid_grant', 'This authorization code was already used');
			}
			if (code.expires_at <= now()) return fail(400, 'invalid_grant', 'This authorization code has expired');
			if (code.client_id !== clientId) return fail(400, 'invalid_grant', 'This code was issued to another client');
			if (form.get('redirect_uri') !== code.redirect_uri) return fail(400, 'invalid_grant', 'redirect_uri does not match the authorization request');
			const resource = form.get('resource');
			if (resource && trimSlash(resource) !== code.resource) return fail(400, 'invalid_target', 'resource does not match the authorization request');
			const verifier = form.get('code_verifier') ?? '';
			if (!PKCE_VERIFIER.test(verifier)) return fail(400, 'invalid_grant', 'code_verifier is missing or malformed');
			const challenge = b64url(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier)));
			if (!safeEqual(challenge, code.code_challenge)) return fail(400, 'invalid_grant', 'code_verifier does not match the code challenge');

			const grantId = randomToken(16);
			const consumed = await db
				.prepare('UPDATE authorization_codes SET consumed_at = ?, grant_id = ? WHERE code_hash = ? AND consumed_at IS NULL')
				.bind(now(), grantId, codeHash)
				.run();
			if (consumed.meta.changes !== 1) return fail(400, 'invalid_grant', 'This authorization code was already used');
			const user = await db.prepare('SELECT blocked_at FROM users WHERE id = ?').bind(code.user_id).first<{ blocked_at: number | null }>();
			if (!user || user.blocked_at !== null) return fail(400, 'invalid_grant', 'This person no longer has access');
			const grant = { id: grantId, user_id: code.user_id, client_id: code.client_id, resource: code.resource, scope: code.scope };
			await db
				.prepare('INSERT INTO grants (id, user_id, client_id, resource, scope, created_at) VALUES (?, ?, ?, ?, ?, ?)')
				.bind(grant.id, grant.user_id, grant.client_id, grant.resource, grant.scope, now())
				.run();
			return json(200, await tokensFor(grant, code.nonce), cors);
		}

		if (grantType === 'refresh_token') {
			const tokenHash = await sha256(form.get('refresh_token') ?? '');
			const row = await db
				.prepare(
					`SELECT r.expires_at, r.used_at, g.id, g.user_id, g.client_id, g.resource, g.scope, g.revoked_at, u.blocked_at
					 FROM refresh_tokens r JOIN grants g ON g.id = r.grant_id JOIN users u ON u.id = g.user_id WHERE r.token_hash = ?`,
				)
				.bind(tokenHash)
				.first<{ expires_at: number; used_at: number | null; id: string; user_id: string; client_id: string; resource: string; scope: string; revoked_at: number | null; blocked_at: number | null }>();
			if (!row) return fail(400, 'invalid_grant', 'Unknown refresh token');
			if (row.client_id !== clientId) return fail(400, 'invalid_grant', 'This refresh token was issued to another client');
			if (row.used_at !== null) {
				// Reuse of a rotated token: someone else has a copy, so the whole grant goes (OAuth 2.1 §4.3.1)
				await revokeGrant(row.id);
				return fail(400, 'invalid_grant', 'This refresh token was already used; sign in again');
			}
			if (row.revoked_at !== null || row.blocked_at !== null) return fail(400, 'invalid_grant', 'This sign-in was revoked; sign in again');
			if (row.expires_at <= now()) return fail(400, 'invalid_grant', 'This refresh token has expired; sign in again');
			const resource = form.get('resource');
			if (resource && trimSlash(resource) !== row.resource) return fail(400, 'invalid_target', 'resource does not match the grant');
			let scope = row.scope;
			const asked = form.get('scope');
			if (asked) {
				const held = new Set(row.scope.split(' '));
				const wanted = asked.split(' ').filter(Boolean);
				if (wanted.some((s) => !held.has(s))) return fail(400, 'invalid_scope', 'A refresh can only keep or narrow the granted scopes');
				scope = [...new Set(wanted)].join(' ');
			}
			const rotated = await db.prepare('UPDATE refresh_tokens SET used_at = ? WHERE token_hash = ? AND used_at IS NULL').bind(now(), tokenHash).run();
			if (rotated.meta.changes !== 1) {
				await revokeGrant(row.id);
				return fail(400, 'invalid_grant', 'This refresh token was already used; sign in again');
			}
			return json(200, await tokensFor({ id: row.id, user_id: row.user_id, client_id: row.client_id, resource: row.resource, scope }, null), cors);
		}

		return fail(400, 'unsupported_grant_type', 'grant_type must be authorization_code or refresh_token');
	}

	async function revoke(request: Request) {
		const cors = corsFor(request);
		const form = await readForm(request);
		if (!form) return oauthError(400, 'invalid_request', 'The request body is too large', cors);
		const value = form.get('token') ?? '';
		const row = await db
			.prepare('SELECT g.id, g.client_id FROM refresh_tokens r JOIN grants g ON g.id = r.grant_id WHERE r.token_hash = ?')
			.bind(await sha256(value))
			.first<{ id: string; client_id: string }>();
		const clientId = form.get('client_id');
		// RFC 7009: answer 200 whatever the token was; only revoke the presenting client's own
		if (row && (!clientId || clientId === row.client_id)) await revokeGrant(row.id);
		return new Response(null, { status: 200, headers: { 'Cache-Control': 'no-store', ...cors } });
	}

	// ── Removing people ─────────────────────────────────────────────

	/**
	 * Forget someone who deletes their account: their address, sign-ins and connected applications.
	 * Doing it twice is fine. If they sign in again they are a new person, with a new id. Someone
	 * blocked stays listed as blocked, or this would let them back in.
	 */
	async function removeUser(userId: string): Promise<void> {
		await db.batch([
			db.prepare('DELETE FROM login_links WHERE email = (SELECT email FROM users WHERE id = ?)').bind(userId),
			db.prepare("DELETE FROM rate_limits WHERE key = 'email:' || (SELECT email FROM users WHERE id = ?)").bind(userId),
			db.prepare('DELETE FROM refresh_tokens WHERE grant_id IN (SELECT id FROM grants WHERE user_id = ?)').bind(userId),
			db.prepare('DELETE FROM grants WHERE user_id = ?').bind(userId),
			db.prepare('DELETE FROM authorization_codes WHERE user_id = ?').bind(userId),
			db.prepare('DELETE FROM consents WHERE user_id = ?').bind(userId),
			db.prepare('DELETE FROM sessions WHERE user_id = ?').bind(userId),
			db.prepare('DELETE FROM users WHERE id = ? AND blocked_at IS NULL').bind(userId),
		]);
	}

	// ── Routing ─────────────────────────────────────────────────────

	async function route(request: Request): Promise<Response> {
		const url = new URL(request.url);
		const path = url.pathname;
		const method = request.method.toUpperCase();
		if (method === 'OPTIONS' && (path === '/oauth/token' || path === '/oauth/revoke')) {
			const cors = corsFor(request);
			return new Response(null, { status: Object.keys(cors).length ? 204 : 403, headers: cors });
		}
		if (method === 'GET' && (path === '/.well-known/openid-configuration' || path === '/.well-known/oauth-authorization-server')) return metadata();
		if (method === 'GET' && path === '/.well-known/jwks.json') return jwks();
		if (method === 'POST' && path === '/oauth/register') return register(request);
		if (method === 'GET' && path === '/oauth/authorize') return authorize(request, url);
		if (method === 'POST' && path === '/oauth/authorize') return decide(request);
		if (method === 'POST' && path === '/oauth/token') return token(request);
		if (method === 'POST' && path === '/oauth/revoke') return revoke(request);
		if (method === 'GET' && path === '/sign-in') return signInForm(request, url);
		if (method === 'POST' && path === '/sign-in') return sendLink(request);
		if (method === 'GET' && path === '/sign-in/verify') return verify(request, url);
		if (options.demoAccount && method === 'POST' && path === '/sign-in/password') return checkPassword(request);
		if (options.google && method === 'POST' && path === '/sign-in/google') return startGoogle(request);
		if (options.google && method === 'GET' && path === '/sign-in/google/callback') return finishGoogle(request, url);
		if (method === 'GET' && path === '/sign-out') return signOut(request);
		if (isIssuerPath(path)) return json(405, { error: 'method_not_allowed' });
		return json(404, { error: 'not_found' });
	}

	return {
		issuer,
		/** The current and previous public keys, for a gateway in the same worker (its `jwks` option). */
		async publicJwks(): Promise<Jwks> {
			return (await keys()).jwks;
		},
		removeUser,
		async fetch(request: Request): Promise<Response> {
			if (problem) {
				console.error(`[issuer] not configured: ${problem}`);
				return json(500, { error: 'issuer_not_configured', error_description: problem });
			}
			try {
				return await route(request);
			} catch (err) {
				console.error('[issuer] unhandled error', err);
				return json(500, { error: 'server_error' });
			}
		},
	};
}

export type Issuer = ReturnType<typeof createIssuer>;
