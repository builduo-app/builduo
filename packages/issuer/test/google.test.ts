/**
 * Signing in with Google, with Google's token endpoint replaced by a stand-in that checks what a
 * real one would and signs in whoever `account` says.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { b64url, sha256 } from '../src/util.js';
import { allow, authorizeUrl, Browser, claimsOf, codeFrom, exchange, freshDb, fullFlow, hidden, ISSUER_URL, pkce, REDIRECT, registerClient, testIssuer, APP_URL, type TestIssuer } from './harness.js';

const google = { clientId: 'client-1.apps.googleusercontent.com', clientSecret: 'google-secret' };
const CALLBACK = `${ISSUER_URL}/sign-in/google/callback`;

let db: D1Database;
let dispose: () => Promise<void>;
let t: TestIssuer;
/** The claims of whoever is signed in at Google; `asked` is the authorize URL the issuer sent them to. */
let account: Record<string, unknown>;
let asked: URL;
let answer: (() => Response) | null;

async function googleFetch(url: string, init: RequestInit) {
	if (answer) return answer();
	const form = new URLSearchParams(init.body as string);
	expect(url).toBe('https://oauth2.googleapis.com/token');
	expect(Object.fromEntries(form)).toMatchObject({ grant_type: 'authorization_code', code: 'google-code', client_id: google.clientId, client_secret: google.clientSecret, redirect_uri: CALLBACK });
	expect(await sha256(form.get('code_verifier')!)).toBe(asked.searchParams.get('code_challenge'));
	const claims = { iss: 'https://accounts.google.com', aud: google.clientId, exp: Math.floor(t.clock.ms / 1000) + 3600, nonce: asked.searchParams.get('nonce'), sub: '1', email_verified: true, ...account };
	return Response.json({ id_token: `${b64url('{}')}.${b64url(JSON.stringify(claims))}.signature` });
}

beforeAll(async () => {
	({ db, dispose } = await freshDb());
});
afterAll(() => dispose());
beforeEach(async () => {
	for (const table of ['rate_limits', 'refresh_tokens', 'grants', 'authorization_codes', 'consents', 'sessions', 'login_links', 'google_sign_ins', 'auth_requests', 'clients', 'users']) {
		await db.prepare(`DELETE FROM ${table}`).run();
	}
	account = { email: 'Ada@acme.test', hd: 'acme.test' };
	answer = null;
	t = await testIssuer(db, { google, googleFetch });
});

const newBrowser = () => new Browser((r) => t.issuer.fetch(r));

/** Press "Sign in with Google" for a client's authorize request, up to Google's own page. */
async function toGoogle(browser: Browser) {
	const { body: client } = await registerClient(t);
	const { verifier, challenge } = await pkce();
	const toSignIn = await browser.get(authorizeUrl({ client_id: client.client_id, code_challenge: challenge, scope: 'openid email mcp:tools' }));
	const page = await (await browser.get(toSignIn.headers.get('location')!)).text();
	const sent = await browser.post('/sign-in/google', { csrf: hidden(page, 'csrf'), request: hidden(page, 'request') });
	expect(sent.status).toBe(302);
	asked = new URL(sent.headers.get('location')!);
	return { client, verifier };
}
const back = (params: Record<string, string> = {}) => `${CALLBACK}?${new URLSearchParams({ code: 'google-code', state: asked.searchParams.get('state')!, ...params })}`;

describe('signing in with Google', () => {
	it('sends the person to Google and brings them back to a token', async () => {
		const browser = newBrowser();
		const { client, verifier } = await toGoogle(browser);
		expect(asked.origin + asked.pathname).toBe('https://accounts.google.com/o/oauth2/v2/auth');
		expect(Object.fromEntries(asked.searchParams)).toMatchObject({ client_id: google.clientId, redirect_uri: CALLBACK, response_type: 'code', scope: 'openid email', code_challenge_method: 'S256' });

		const signedIn = await browser.get(back());
		expect(signedIn.status).toBe(302);
		const { code } = codeFrom(await allow(browser, await browser.get(signedIn.headers.get('location')!)));
		const { body } = await exchange(t, { grant_type: 'authorization_code', code, code_verifier: verifier, client_id: client.client_id, redirect_uri: REDIRECT, resource: APP_URL });
		expect(claimsOf(body.access_token)).toMatchObject({ email: 'ada@acme.test', email_verified: true });
	});

	it('is the same person as with an email link', async () => {
		const byLink = await fullFlow(t);
		const browser = newBrowser();
		await toGoogle(browser);
		await browser.get(back());
		const { results } = await db.prepare('SELECT id FROM users').all<{ id: string }>();
		expect(results.map((r) => r.id)).toEqual([claimsOf(byLink.tokens.body.access_token).sub]);
	});

	it('works once, and only in the browser that started it, in time', async () => {
		const browser = newBrowser();
		await toGoogle(browser);
		const stranger = newBrowser();
		await stranger.get('/sign-in');
		expect((await stranger.get(back())).status).toBe(400);
		expect((await newBrowser().get(back())).status).toBe(400);
		expect((await browser.get(back({ state: 'made-up' }))).status).toBe(400);
		expect((await browser.get(back())).status).toBe(302);
		expect((await browser.get(back())).status).toBe(400);

		const slow = newBrowser();
		await toGoogle(slow);
		t.clock.ms += 16 * 60_000;
		expect((await slow.get(back())).status).toBe(400);
	});

	it('needs the form of this browser', async () => {
		const browser = newBrowser();
		await browser.get('/sign-in');
		expect((await browser.post('/sign-in/google', { csrf: 'x'.repeat(43) })).status).toBe(403);
		expect((await newBrowser().post('/sign-in/google', {})).status).toBe(403);
	});

	it('returns to the form when the person cancels', async () => {
		const browser = newBrowser();
		await toGoogle(browser);
		const res = await browser.get(`${CALLBACK}?${new URLSearchParams({ error: 'access_denied', state: asked.searchParams.get('state')! })}`);
		expect(res.headers.get('location')).toMatch(/^\/sign-in\?request=/);
	});
});

describe('who may sign in', () => {
	async function outcome(claims: Record<string, unknown>) {
		account = claims;
		const browser = newBrowser();
		await toGoogle(browser);
		const res = await browser.get(back());
		return { status: res.status, text: await res.text(), signedIn: browser.jar.has('issuer_session') };
	}

	it('applies the allowlist and blocks', async () => {
		expect(await outcome({ email: 'eve@other.test', hd: 'other.test' })).toMatchObject({ status: 403, signedIn: false });
		await fullFlow(t);
		await db.prepare('UPDATE users SET blocked_at = 1').run();
		expect(await outcome({ email: 'ada@acme.test', hd: 'acme.test' })).toMatchObject({ status: 403, signedIn: false });
	});

	it('only takes addresses Google hosts', async () => {
		const unhosted = await outcome({ email: 'ada@acme.test' });
		expect(unhosted).toMatchObject({ status: 403, signedIn: false });
		expect(unhosted.text).toContain('email link');
		expect(await outcome({ email: 'ada@acme.test', hd: 'acme.test', email_verified: false })).toMatchObject({ status: 403, signedIn: false });
		t = await testIssuer(db, { google, googleFetch, openSignUp: true });
		expect(await outcome({ email: 'ada@gmail.com' })).toMatchObject({ status: 302, signedIn: true });
		expect(await outcome({ email: 'ada@gmail.com.evil.test' })).toMatchObject({ status: 403, signedIn: false });
	});

	it.each([
		['another issuer', { iss: 'https://accounts.evil.test' }],
		['another client', { aud: 'someone-else' }],
		['another sign-in', { nonce: 'other' }],
		['an expired token', { exp: 1 }],
		['no address', { email: undefined }],
	])('refuses an ID token with %s', async (_name, claims) => {
		const log = vi.spyOn(console, 'error').mockImplementation(() => {});
		expect(await outcome({ email: 'ada@acme.test', hd: 'acme.test', ...claims })).toMatchObject({ status: 502, signedIn: false });
		log.mockRestore();
	});

	it('says so when Google refuses, without logging a credential', async () => {
		const log = vi.spyOn(console, 'error').mockImplementation(() => {});
		answer = () => Response.json({ error: 'invalid_client' }, { status: 401 });
		expect(await outcome({})).toMatchObject({ status: 502, signedIn: false });
		answer = () => new Response('<html>');
		expect(await outcome({})).toMatchObject({ status: 502, signedIn: false });
		const logged = JSON.stringify(log.mock.calls);
		log.mockRestore();
		expect(logged).toContain('invalid_client');
		expect(logged).not.toContain(google.clientSecret);
	});
});

describe('setting it up', () => {
	it('is off without a client', async () => {
		t = await testIssuer(db);
		const browser = newBrowser();
		const page = await (await browser.get('/sign-in')).text();
		expect(page).not.toContain('Google');
		expect((await browser.post('/sign-in/google', { csrf: hidden(page, 'csrf') })).status).toBe(405);
		expect((await browser.get(`${CALLBACK}?code=a&state=b`)).status).toBe(405);
	});

	it('refuses to start with half a client', async () => {
		t = await testIssuer(db, { google: { clientId: google.clientId, clientSecret: '' } });
		const res = await t.fetch(`${ISSUER_URL}/sign-in`);
		expect(res.status).toBe(500);
		expect(await res.text()).toContain('GOOGLE_CLIENT_SECRET');
	});
});
