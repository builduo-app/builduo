/**
 * @builduo/issuer through its fetch seam: discovery, keys, registration, the authorization-code
 * flow with email-link sign-in and consent, tokens, rotation and revocation, and the abuse cases
 * the spec lists. Storage is a real local D1 (Miniflare) with the package's migrations.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearJwksCache, verifyAccessToken } from '@builduo/gateway';
import { createIssuer, ISSUER_PATHS, LIMIT_PER_EMAIL, LIMIT_PER_IP } from '../src/issuer.js';
// @ts-expect-error the CLI is plain JavaScript
import { revokeStatements, USERS_SQL } from '../../cli/src/issuer.mjs';
// @ts-expect-error the CLI is plain JavaScript
import { ISSUER_PATHS as CLI_ISSUER_PATHS } from '../../cli/src/self-host.mjs';
import { USER_ID_PATTERN } from '../src/util.js';
import { esc, type IssuerPages } from '../src/pages.js';
import {
	allow,
	APP_URL,
	authorizeUrl,
	Browser,
	claimsOf,
	codeFrom,
	exchange,
	freshDb,
	fullFlow,
	hidden,
	ISSUER_URL,
	keyJson,
	pkce,
	REDIRECT,
	registerClient,
	signIn,
	testIssuer,
	type TestIssuer,
} from './harness.js';

let db: D1Database;
let dispose: () => Promise<void>;
let t: TestIssuer;

beforeAll(async () => {
	({ db, dispose } = await freshDb());
});
afterAll(() => dispose());
beforeEach(async () => {
	for (const table of ['rate_limits', 'refresh_tokens', 'grants', 'authorization_codes', 'consents', 'sessions', 'login_links', 'google_sign_ins', 'auth_requests', 'clients', 'users']) {
		await db.prepare(`DELETE FROM ${table}`).run();
	}
	t = await testIssuer(db);
});

/** Verify an access token the way the gateway does, against the issuer's published JWKS. */
async function gatewayVerifies(token: string, issuer = t) {
	clearJwksCache();
	const spy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => issuer.fetch(String(input instanceof Request ? input.url : input)));
	try {
		return await verifyAccessToken(token, { jwksUrl: `${ISSUER_URL}/.well-known/jwks.json`, issuer: ISSUER_URL, audience: APP_URL, scope: 'mcp:tools' });
	} finally {
		spy.mockRestore();
	}
}

describe('refusing to start', () => {
	const start = async (overrides: Record<string, unknown>) => {
		const res = await (await testIssuer(db, overrides)).fetch(`${ISSUER_URL}/.well-known/openid-configuration`);
		return { status: res.status, body: (await res.json()) as { error: string; error_description: string } };
	};

	it('without an allowlist unless OPEN_SIGN_UP is set', async () => {
		const res = await start({ allowedEmailDomains: [], allowedEmails: [] });
		expect(res.status).toBe(500);
		expect(res.body.error_description).toMatch(/OPEN_SIGN_UP/);
		expect((await start({ allowedEmailDomains: [], openSignUp: true })).status).toBe(200);
	});

	it('with DEV_LOG_LINKS on a public issuer URL', async () => {
		expect((await start({ devLogLinks: true })).body.error_description).toMatch(/DEV_LOG_LINKS/);
		const local = await testIssuer(db, { devLogLinks: true, issuerUrl: 'http://localhost:8787', sendMail: undefined });
		expect((await local.fetch('http://localhost:8787/.well-known/openid-configuration')).status).toBe(200);
	});

	it('without a signing key, naming the command that makes one', async () => {
		expect((await start({ signingKey: '' })).body.error_description).toMatch(/builduo issuer keygen/);
	});

	it('with no way to send mail, or no resources, or a trailing slash on the issuer URL', async () => {
		expect((await start({ sendMail: undefined })).body.error_description).toMatch(/MAIL/);
		expect((await start({ resources: [] })).body.error_description).toMatch(/RESOURCES/);
		expect((await start({ issuerUrl: `${ISSUER_URL}/` })).body.error_description).toMatch(/slash/);
	});

	it('with a csp that sets frame-ancestors (it would beat the forced none)', async () => {
		expect((await start({ csp: "default-src 'self'; frame-ancestors *" })).body.error_description).toMatch(/frame-ancestors/);
	});
});

describe('discovery and keys', () => {
	it('publishes OpenID and RFC 8414 metadata with the same content', async () => {
		const oidc = await (await t.fetch(`${ISSUER_URL}/.well-known/openid-configuration`)).json();
		const as = await (await t.fetch(`${ISSUER_URL}/.well-known/oauth-authorization-server`)).json();
		expect(oidc).toEqual(as);
		expect(oidc).toMatchObject({
			issuer: ISSUER_URL,
			authorization_endpoint: `${ISSUER_URL}/oauth/authorize`,
			token_endpoint: `${ISSUER_URL}/oauth/token`,
			registration_endpoint: `${ISSUER_URL}/oauth/register`,
			jwks_uri: `${ISSUER_URL}/.well-known/jwks.json`,
			code_challenge_methods_supported: ['S256'],
			token_endpoint_auth_methods_supported: ['none'],
			client_id_metadata_document_supported: true,
		});
	});

	it('publishes the current and previous keys, and signs with the current one', async () => {
		const previous = await keyJson();
		const old = await testIssuer(db, { signingKey: previous });
		const { tokens: oldTokens } = await fullFlow(old);

		const rotated = await testIssuer(db, { signingKey: await keyJson(), previousSigningKey: previous });
		const jwks = (await (await rotated.fetch(`${ISSUER_URL}/.well-known/jwks.json`)).json()) as { keys: { kid: string; d?: string }[] };
		expect(jwks.keys).toHaveLength(2);
		expect(jwks.keys.every((k) => k.d === undefined)).toBe(true);

		// A token from before the rotation still verifies; a new one is signed with the new key
		await expect(gatewayVerifies(oldTokens.body.access_token, rotated)).resolves.toMatchObject({ aud: APP_URL });
		const { tokens } = await fullFlow(rotated);
		const kid = JSON.parse(atob(tokens.body.access_token.split('.')[0].replace(/-/g, '+').replace(/_/g, '/'))).kid;
		expect(kid).toBe(jwks.keys[0].kid);

		// Once the previous key is removed, the old token stops verifying
		const after = await testIssuer(db, { signingKey: rotated.options.signingKey });
		await expect(gatewayVerifies(oldTokens.body.access_token, after)).rejects.toThrow(/signing key/);
	});
});

describe('dynamic client registration', () => {
	it('registers a public client', async () => {
		const res = await registerClient(t);
		expect(res.status).toBe(201);
		expect(res.body.client_id).toMatch(/^dcr_/);
		expect(res.body).toMatchObject({ redirect_uris: [REDIRECT], token_endpoint_auth_method: 'none', client_name: 'Test client' });
	});

	it.each([
		[{ redirect_uris: [] }, 'invalid_redirect_uri'],
		[{ redirect_uris: ['http://evil.example/cb'] }, 'invalid_redirect_uri'],
		[{ redirect_uris: ['javascript:alert(1)'] }, 'invalid_redirect_uri'],
		[{ redirect_uris: ['https://client.example/cb#frag'] }, 'invalid_redirect_uri'],
		[{ token_endpoint_auth_method: 'client_secret_basic' }, 'invalid_client_metadata'],
		[{ grant_types: ['client_credentials'] }, 'invalid_client_metadata'],
	])('refuses %j', async (body, error) => {
		const res = await registerClient(t, body);
		expect(res.status).toBe(400);
		expect(res.body.error).toBe(error);
	});

	it('accepts loopback http and custom schemes for native apps', async () => {
		expect((await registerClient(t, { redirect_uris: ['http://127.0.0.1/cb', 'http://localhost:3000/cb', 'com.example.app:/cb'] })).status).toBe(201);
	});

	it('deletes registrations nobody used for 30 days', async () => {
		const { body: stale } = await registerClient(t);
		t.clock.ms += 31 * 24 * 3600_000;
		await registerClient(t);
		const { challenge } = await pkce();
		const res = await t.fetch(authorizeUrl({ client_id: stale.client_id, code_challenge: challenge }));
		expect(res.status).toBe(400);
		expect(await res.text()).toMatch(/not registered/);
	});
});

describe('Client ID Metadata Documents', () => {
	const CIMD = 'https://app.client.example/oauth/client.json';
	const doc = (over: Record<string, unknown> = {}) => ({ client_id: CIMD, client_name: 'Metadata client', redirect_uris: [REDIRECT], ...over });

	async function withDocument(body: unknown, status = 200) {
		let fetches = 0;
		const issuer = await testIssuer(db, {
			fetchClientMetadata: async () => {
				fetches++;
				return new Response(typeof body === 'string' ? body : JSON.stringify(body), { status });
			},
		});
		return { issuer, fetches: () => fetches };
	}

	it('uses the document as the client, caches it for a day, and says who identified it', async () => {
		const { issuer, fetches } = await withDocument(doc());
		const { challenge } = await pkce();
		const browser = new Browser((r) => issuer.issuer.fetch(r));
		const consent = await signIn(issuer, browser, authorizeUrl({ client_id: CIMD, code_challenge: challenge }));
		const html = await consent.text();
		expect(html).toContain('Metadata client');
		expect(html).toContain('app.client.example');
		expect(html).not.toContain('Unverified');
		await issuer.fetch(authorizeUrl({ client_id: CIMD, code_challenge: challenge }));
		expect(fetches()).toBe(1);
		issuer.clock.ms += 25 * 3600_000;
		await issuer.fetch(authorizeUrl({ client_id: CIMD, code_challenge: challenge }));
		expect(fetches()).toBe(2);
	});

	it.each([
		['a client_id that differs from the URL', doc({ client_id: 'https://other.example/client.json' })],
		['a non-public client', doc({ token_endpoint_auth_method: 'client_secret_post' })],
		['a client that always needs a key', doc({ token_endpoint_auth_method: 'private_key_jwt', token_endpoint_auth_methods_supported: ['private_key_jwt'] })],
		['a plain-http redirect', doc({ redirect_uris: ['http://evil.example/cb'] })],
		['a document over 64 KB', JSON.stringify(doc({ client_name: 'x'.repeat(70_000) }))],
	])('refuses %s', async (_label, body) => {
		const { issuer } = await withDocument(body);
		const { challenge } = await pkce();
		const res = await issuer.fetch(authorizeUrl({ client_id: CIMD, code_challenge: challenge }));
		expect(res.status).toBe(400);
	});

	// What https://chatgpt.com/oauth/client.json says: it prefers a signed key but can do without.
	it('connects ChatGPT, which can also be a public client', async () => {
		const id = 'https://chatgpt.com/oauth/client.json';
		const redirect_uri = 'https://chatgpt.com/connector_platform_oauth_redirect';
		const { issuer } = await withDocument({
			client_id: id,
			client_name: 'ChatGPT',
			redirect_uris: [redirect_uri],
			token_endpoint_auth_method: 'private_key_jwt',
			token_endpoint_auth_methods_supported: ['none', 'private_key_jwt'],
			grant_types: ['authorization_code', 'refresh_token', 'urn:ietf:params:oauth:grant-type:jwt-bearer'],
			response_types: ['code'],
			jwks_uri: 'https://chatgpt.com/oauth/jwks.json',
		});
		const { verifier, challenge } = await pkce();
		const browser = new Browser((r) => issuer.issuer.fetch(r));
		const consent = await signIn(issuer, browser, authorizeUrl({ client_id: id, code_challenge: challenge, redirect_uri }));
		const { code } = codeFrom(await allow(browser, consent));
		const tokens = await exchange(issuer, { grant_type: 'authorization_code', code, code_verifier: verifier, client_id: id, redirect_uri });
		expect(tokens.status).toBe(200);
		expect(claimsOf(tokens.body.access_token)).toMatchObject({ client_id: id, email: 'ada@acme.test' });
	});

	it("never fetches from loopback or IP-literal hosts", async () => {
		const { issuer, fetches } = await withDocument(doc());
		const { challenge } = await pkce();
		for (const id of ['https://localhost/client.json', 'https://127.0.0.1/client.json', 'https://10.0.0.1/c.json']) {
			expect((await issuer.fetch(authorizeUrl({ client_id: id, code_challenge: challenge }))).status).toBe(400);
		}
		expect(fetches()).toBe(0);
	});
});

describe('authorization code flow', () => {
	it('signs in by email link, asks for consent, and issues tokens the gateway accepts', async () => {
		const { tokens, client } = await fullFlow(t);
		expect(tokens.status).toBe(200);
		expect(tokens.headers.get('cache-control')).toBe('no-store');
		expect(tokens.body).toMatchObject({ token_type: 'Bearer', expires_in: 3600, scope: 'openid email mcp:tools' });
		const claims = await gatewayVerifies(tokens.body.access_token);
		expect(claims).toMatchObject({ iss: ISSUER_URL, aud: APP_URL, email: 'ada@acme.test', email_verified: true, client_id: client.client_id });
		expect(claims.sub).toMatch(USER_ID_PATTERN);
		expect(claimsOf(tokens.body.id_token)).toMatchObject({ aud: client.client_id, sub: claims.sub, email: 'ada@acme.test' });
		expect(t.mail[0]).toMatchObject({ to: 'ada@acme.test', from: 'sign-in@acme.test', subject: 'Sign in to Acme tools' });
	});

	it('gives the same person the same id at every app and client', async () => {
		const two = await testIssuer(db, { resources: [APP_URL, 'https://crm.acme.test'], signingKey: t.options.signingKey });
		const a = await fullFlow(two);
		const { body: client } = await registerClient(two);
		const { verifier, challenge } = await pkce();
		const consent = await a.browser.get(authorizeUrl({ client_id: client.client_id, code_challenge: challenge, resource: 'https://crm.acme.test' }));
		const { code } = codeFrom(await allow(a.browser, consent));
		const b = await exchange(two, { grant_type: 'authorization_code', code, code_verifier: verifier, client_id: client.client_id, redirect_uri: REDIRECT });
		expect(claimsOf(b.body.access_token).sub).toBe(claimsOf(a.tokens.body.access_token).sub);
		expect(claimsOf(b.body.access_token).aud).toBe('https://crm.acme.test');
	});

	it('remembers consent per client and resource, and asks again for new scopes', async () => {
		const { client, browser } = await fullFlow(t, { scope: 'mcp:tools' });
		const { challenge } = await pkce();
		const again = await browser.get(authorizeUrl({ client_id: client.client_id, code_challenge: challenge, scope: 'mcp:tools' }));
		expect(again.status).toBe(302);
		expect(codeFrom(again)).toMatchObject({ state: 'st-1', iss: ISSUER_URL });
		const more = await browser.get(authorizeUrl({ client_id: client.client_id, code_challenge: challenge, scope: 'mcp:tools offline_access' }));
		expect(more.status).toBe(200);
		expect(await more.text()).toContain('Stay signed in');
	});

	it('marks a self-registered client as unverified on the consent page', async () => {
		const { body: client } = await registerClient(t, { client_name: '<script>x</script>Claude' });
		const { challenge } = await pkce();
		const consent = await signIn(t, new Browser((r) => t.issuer.fetch(r)), authorizeUrl({ client_id: client.client_id, code_challenge: challenge }));
		const html = await consent.text();
		expect(html).toContain('Unverified application');
		expect(html).toContain('&lt;script&gt;x&lt;/script&gt;Claude');
		expect(html).not.toContain('<script>x');
	});

	it('sends a denial back to the client', async () => {
		const { body: client } = await registerClient(t);
		const { challenge } = await pkce();
		const browser = new Browser((r) => t.issuer.fetch(r));
		const consent = await signIn(t, browser, authorizeUrl({ client_id: client.client_id, code_challenge: challenge }));
		const html = await consent.text();
		const res = await browser.post('/oauth/authorize', { csrf: hidden(html, 'csrf'), request: hidden(html, 'request'), decision: 'deny' });
		const loc = new URL(res.headers.get('location')!);
		expect(loc.searchParams.get('error')).toBe('access_denied');
		expect(loc.searchParams.get('state')).toBe('st-1');
	});

	it('refuses a consent post without the session CSRF value', async () => {
		const { body: client } = await registerClient(t);
		const { challenge } = await pkce();
		const browser = new Browser((r) => t.issuer.fetch(r));
		const consent = await signIn(t, browser, authorizeUrl({ client_id: client.client_id, code_challenge: challenge }));
		const res = await browser.post('/oauth/authorize', { csrf: 'forged', request: hidden(await consent.text(), 'request'), decision: 'allow' });
		expect(res.status).toBe(403);
	});
});

describe('authorize request rules', () => {
	let clientId: string;
	let challenge: string;
	beforeEach(async () => {
		clientId = (await registerClient(t)).body.client_id;
		challenge = (await pkce()).challenge;
	});

	it('shows an error page (no redirect) for an unknown client or an unregistered redirect URI', async () => {
		expect((await t.fetch(authorizeUrl({ client_id: 'dcr_nope', code_challenge: challenge }))).status).toBe(400);
		const res = await t.fetch(authorizeUrl({ client_id: clientId, code_challenge: challenge, redirect_uri: 'https://evil.example/cb' }));
		expect(res.status).toBe(400);
		expect(res.headers.get('location')).toBeNull();
	});

	it.each([
		[{ code_challenge_method: 'plain' }, 'invalid_request'],
		[{ code_challenge: '' }, 'invalid_request'],
		[{ response_type: 'token' }, 'unsupported_response_type'],
		[{ resource: 'https://other-app.test' }, 'invalid_target'],
	])('redirects %j back with %s', async (params, error) => {
		const res = await t.fetch(authorizeUrl({ client_id: clientId, code_challenge: challenge, ...params }));
		expect(res.status).toBe(302);
		expect(new URL(res.headers.get('location')!).searchParams.get('error')).toBe(error);
	});

	it('defaults a missing resource when there is only one, and requires it when there are several', async () => {
		const url = authorizeUrl({ client_id: clientId, code_challenge: challenge }).replace(/&resource=[^&]+/, '');
		expect((await t.fetch(url)).headers.get('location')).toMatch(/^\/sign-in/);
		const two = await testIssuer(db, { resources: [APP_URL, 'https://crm.acme.test'] });
		const c2 = (await registerClient(two)).body.client_id;
		const res = await two.fetch(authorizeUrl({ client_id: c2, code_challenge: challenge }).replace(/&resource=[^&]+/, ''));
		expect(new URL(res.headers.get('location')!).searchParams.get('error')).toBe('invalid_target');
	});

	it('accepts a loopback redirect on any port', async () => {
		const native = (await registerClient(t, { redirect_uris: ['http://127.0.0.1/callback'] })).body.client_id;
		const res = await t.fetch(authorizeUrl({ client_id: native, code_challenge: challenge, redirect_uri: 'http://127.0.0.1:53124/callback' }));
		expect(res.headers.get('location')).toMatch(/^\/sign-in/);
	});

	it('drops unknown scopes instead of refusing', async () => {
		const { tokens } = await fullFlow(t, { scope: 'mcp:tools admin:everything' });
		expect(tokens.body.scope).toBe('mcp:tools');
	});
});

describe('token endpoint', () => {
	it('refuses a wrong verifier, another client, a wrong redirect URI or resource, and an expired code', async () => {
		const { body: client } = await registerClient(t);
		const { verifier, challenge } = await pkce();
		const browser = new Browser((r) => t.issuer.fetch(r));
		const codes: string[] = [];
		for (let i = 0; i < 5; i++) {
			const res = i === 0 ? await allow(browser, await signIn(t, browser, authorizeUrl({ client_id: client.client_id, code_challenge: challenge }))) : await browser.get(authorizeUrl({ client_id: client.client_id, code_challenge: challenge }));
			codes.push(codeFrom(res).code);
		}
		const base = { grant_type: 'authorization_code', code_verifier: verifier, client_id: client.client_id, redirect_uri: REDIRECT };
		expect((await exchange(t, { ...base, code: codes[0], code_verifier: (await pkce()).verifier })).body.error).toBe('invalid_grant');
		expect((await exchange(t, { ...base, code: codes[1], client_id: 'dcr_other' })).body.error).toBe('invalid_grant');
		expect((await exchange(t, { ...base, code: codes[2], redirect_uri: 'https://client.example/other' })).body.error).toBe('invalid_grant');
		expect((await exchange(t, { ...base, code: codes[3], resource: 'https://other-app.test' })).body.error).toBe('invalid_target');
		t.clock.ms += 61_000;
		expect((await exchange(t, { ...base, code: codes[4] })).body.error).toBe('invalid_grant');
	});

	it('refuses client secrets and unknown grant types', async () => {
		expect((await exchange(t, { grant_type: 'authorization_code', client_id: 'x', client_secret: 's' })).body.error).toBe('invalid_client');
		expect((await exchange(t, { grant_type: 'password', client_id: 'x' })).body.error).toBe('unsupported_grant_type');
	});

	it('revokes what a code produced when the code is replayed', async () => {
		const { tokens, code, verifier, client } = await fullFlow(t);
		const replay = await exchange(t, { grant_type: 'authorization_code', code, code_verifier: verifier, client_id: client.client_id, redirect_uri: REDIRECT });
		expect(replay.body.error).toBe('invalid_grant');
		const refresh = await exchange(t, { grant_type: 'refresh_token', refresh_token: tokens.body.refresh_token, client_id: client.client_id });
		expect(refresh.body.error).toBe('invalid_grant');
	});

	it('rotates refresh tokens, and revokes the grant when a spent one is reused', async () => {
		const { tokens, client } = await fullFlow(t);
		const first = tokens.body.refresh_token;
		const next = await exchange(t, { grant_type: 'refresh_token', refresh_token: first, client_id: client.client_id });
		expect(next.status).toBe(200);
		expect(next.body.refresh_token).not.toBe(first);
		await gatewayVerifies(next.body.access_token);

		const reuse = await exchange(t, { grant_type: 'refresh_token', refresh_token: first, client_id: client.client_id });
		expect(reuse.body.error).toBe('invalid_grant');
		// The attacker's reuse also ends the legitimate holder's chain
		const after = await exchange(t, { grant_type: 'refresh_token', refresh_token: next.body.refresh_token, client_id: client.client_id });
		expect(after.body.error).toBe('invalid_grant');
	});

	it('lets a refresh narrow scopes but never widen them, and expires refresh tokens after 30 days of no use', async () => {
		const { tokens, client } = await fullFlow(t, { scope: 'email mcp:tools' });
		const wider = await exchange(t, { grant_type: 'refresh_token', refresh_token: tokens.body.refresh_token, client_id: client.client_id, scope: 'mcp:tools offline_access' });
		expect(wider.body.error).toBe('invalid_scope');
		const narrow = await exchange(t, { grant_type: 'refresh_token', refresh_token: tokens.body.refresh_token, client_id: client.client_id, scope: 'mcp:tools' });
		expect(narrow.body.scope).toBe('mcp:tools');
		t.clock.ms += 31 * 24 * 3600_000;
		expect((await exchange(t, { grant_type: 'refresh_token', refresh_token: narrow.body.refresh_token, client_id: client.client_id })).body.error).toBe('invalid_grant');
	});

	it('revocation ends the grant (RFC 7009)', async () => {
		const { tokens, client } = await fullFlow(t);
		const res = await t.fetch(`${ISSUER_URL}/oauth/revoke`, { method: 'POST', body: new URLSearchParams({ token: tokens.body.refresh_token, client_id: client.client_id }) });
		expect(res.status).toBe(200);
		expect((await exchange(t, { grant_type: 'refresh_token', refresh_token: tokens.body.refresh_token, client_id: client.client_id })).body.error).toBe('invalid_grant');
		// Unknown tokens get 200 too
		expect((await t.fetch(`${ISSUER_URL}/oauth/revoke`, { method: 'POST', body: new URLSearchParams({ token: 'nope' }) })).status).toBe(200);
	});

	it('answers CORS for CORS_ORIGINS only', async () => {
		const withCors = await testIssuer(db, { corsOrigins: ['https://frontend.acme.test'] });
		const ok = await withCors.fetch(`${ISSUER_URL}/oauth/token`, { method: 'OPTIONS', headers: { Origin: 'https://frontend.acme.test' } });
		expect(ok.status).toBe(204);
		expect(ok.headers.get('access-control-allow-origin')).toBe('https://frontend.acme.test');
		const no = await withCors.fetch(`${ISSUER_URL}/oauth/token`, { method: 'OPTIONS', headers: { Origin: 'https://evil.test' } });
		expect(no.headers.get('access-control-allow-origin')).toBeNull();
	});
});

describe('sign-in abuse cases', () => {
	async function startSignIn(browser: Browser) {
		const { body: client } = await registerClient(t);
		const { challenge } = await pkce();
		const first = await browser.get(authorizeUrl({ client_id: client.client_id, code_challenge: challenge }));
		const html = await (await browser.get(first.headers.get('location')!)).text();
		return { csrf: hidden(html, 'csrf'), request: hidden(html, 'request') };
	}

	it('gives a disallowed address the same answer and sends nothing', async () => {
		const browser = new Browser((r) => t.issuer.fetch(r));
		const form = await startSignIn(browser);
		const allowed = await browser.post('/sign-in', { ...form, email: 'ada@acme.test' });
		const denied = await browser.post('/sign-in', { ...form, email: 'mallory@evil.test' });
		expect(denied.status).toBe(allowed.status);
		expect((await denied.text()).replace('mallory@evil.test', 'X')).toBe((await allowed.text()).replace('ada@acme.test', 'X'));
		expect(t.mail.map((m) => m.to)).toEqual(['ada@acme.test']);
	});

	it("doesn't sign in another browser that opens the link, and doesn't use the link up", async () => {
		const browser = new Browser((r) => t.issuer.fetch(r));
		await browser.post('/sign-in', { ...(await startSignIn(browser)), email: 'ada@acme.test' });
		const elsewhere = new Browser((r) => t.issuer.fetch(r));
		const other = await elsewhere.get(t.mail[0].link);
		expect(other.status).toBe(403);
		expect(await other.text()).toMatch(/same browser/);
		expect(elsewhere.jar.has('issuer_session')).toBe(false);
		expect((await browser.get(t.mail[0].link)).status).toBe(302);
	});

	it('uses a link once, and only within 15 minutes', async () => {
		const browser = new Browser((r) => t.issuer.fetch(r));
		const form = await startSignIn(browser);
		await browser.post('/sign-in', { ...form, email: 'ada@acme.test' });
		expect((await browser.get(t.mail[0].link)).status).toBe(302);
		expect((await browser.get(t.mail[0].link)).status).toBe(410);
		await browser.post('/sign-in', { ...form, email: 'ada@acme.test' });
		t.clock.ms += 16 * 60_000;
		expect((await browser.get(t.mail[1].link)).status).toBe(410);
	});

	it('refuses a sign-in post without the browser cookie (cross-site)', async () => {
		const res = await t.fetch(`${ISSUER_URL}/sign-in`, { method: 'POST', body: new URLSearchParams({ email: 'ada@acme.test', csrf: 'x' }) });
		expect(res.status).toBe(403);
		expect(t.mail).toHaveLength(0);
	});

	it(`allows ${LIMIT_PER_EMAIL} links per address and ${LIMIT_PER_IP} per IP each hour`, async () => {
		const browser = new Browser((r) => t.issuer.fetch(r));
		const form = await startSignIn(browser);
		for (let i = 0; i < LIMIT_PER_EMAIL; i++) expect((await browser.post('/sign-in', { ...form, email: 'ada@acme.test' })).status).toBe(200);
		expect((await browser.post('/sign-in', { ...form, email: 'ada@acme.test' })).status).toBe(429);

		const fromOneIp = new Browser((r) => t.issuer.fetch(r), '192.0.2.50');
		const f2 = await startSignIn(fromOneIp);
		let last = 0;
		for (let i = 0; i <= LIMIT_PER_IP; i++) last = (await fromOneIp.post('/sign-in', { ...f2, email: `p${i}@acme.test` })).status;
		expect(last).toBe(429);

		t.clock.ms += 3600_000;
		expect((await browser.post('/sign-in', { ...form, email: 'ada@acme.test' })).status).toBe(200);
	});

	it('logs links instead of mailing them with DEV_LOG_LINKS on localhost', async () => {
		const log = vi.spyOn(console, 'log').mockImplementation(() => {});
		const local = createIssuer({ ...t.options, issuerUrl: 'http://localhost:8787', resources: ['http://localhost:8788'], devLogLinks: true, sendMail: undefined });
		const browser = new Browser((r) => local.fetch(new Request(r.url.replace(ISSUER_URL, 'http://localhost:8787'), r)));
		const html = await (await browser.get('/sign-in')).text();
		await browser.post('/sign-in', { email: 'ada@acme.test', csrf: hidden(html, 'csrf') });
		expect(log.mock.calls.flat().join(' ')).toMatch(/sign-in link for ada@acme\.test: http:\/\/localhost:8787\/sign-in\/verify\?token=/);
		log.mockRestore();
	});

	it('signs out', async () => {
		const { browser, client } = await fullFlow(t);
		await browser.get('/sign-out');
		const { challenge } = await pkce();
		expect((await browser.get(authorizeUrl({ client_id: client.client_id, code_challenge: challenge }))).headers.get('location')).toMatch(/^\/sign-in/);
	});

	it('returns to the app after signing out, and to no other site', async () => {
		const two = await testIssuer(db, { corsOrigins: ['https://www.acme.test'] });
		const signOutTo = (browser: Browser, uri: string) => browser.get(`/sign-out?post_logout_redirect_uri=${encodeURIComponent(uri)}`);
		for (const uri of [`${APP_URL}/welcome?from=app`, 'https://www.acme.test/']) {
			const { browser, client } = await fullFlow(two);
			const res = await signOutTo(browser, uri);
			expect(res.status).toBe(302);
			expect(res.headers.get('location')).toBe(uri);
			const { challenge } = await pkce();
			expect((await browser.get(authorizeUrl({ client_id: client.client_id, code_challenge: challenge }))).headers.get('location')).toMatch(/^\/sign-in/);
		}
		const { browser } = await fullFlow(two);
		for (const uri of ['https://evil.example/', `${APP_URL}.evil.example/`, `${APP_URL}@evil.example/`, '//evil.example', 'javascript:alert(1)', '/welcome', '']) {
			const res = await signOutTo(browser, uri);
			expect(res.status, uri).toBe(200);
			expect(res.headers.get('location'), uri).toBeNull();
		}
	});
});

describe('custom pages', () => {
	const doc = (tag: string, body = '') => `<!doctype html><title>${tag}</title><h1>${tag}</h1>${body}`;
	const pages: IssuerPages = {
		signIn: (v) =>
			doc(
				'my sign-in',
				`<form method="post" action="/sign-in"><input type="hidden" name="csrf" value="${esc(v.csrf)}">${v.requestId ? `<input type="hidden" name="request" value="${esc(v.requestId)}">` : ''}<input name="email">${v.error ? `<p>${esc(v.error)}</p>` : ''}</form>`,
			),
		password: (v) => doc('my password', esc(v.email)),
		checkInbox: (v) => doc('my inbox', esc(v.email)),
		consent: (v) => doc('my consent', `<input type="hidden" name="csrf" value="${esc(v.csrf)}"><input type="hidden" name="request" value="${esc(v.requestId)}">`),
		message: (v) => doc('my message', esc(v.title)),
		mail: (v) => ({ subject: `Your ${v.appName} link`, text: v.link, html: `<a href="${esc(v.link)}">go</a>` }),
	};
	const DEFAULT_CSP = "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'";

	it('runs the whole flow on custom pages and mail, keeping status codes and security headers', async () => {
		const c = await testIssuer(db, { pages });
		const seen: Response[] = [];
		const browser = new Browser(async (r) => {
			const res = await c.issuer.fetch(r);
			if (res.headers.get('content-type')?.startsWith('text/html')) seen.push(res.clone());
			return res;
		});
		const { tokens } = await fullFlow(c, { browser });
		expect(tokens.status).toBe(200);

		expect(c.mail[0].subject).toBe('Your Acme tools link');
		expect(c.mail[0].html).toMatch(/>go</);
		expect(c.mail[0].link).toMatch(/^https:\/\/auth\.acme\.test\/sign-in\/verify\?token=/);

		// A spent link: the custom message page, with the issuer's 410
		const spent = await browser.get(c.mail[0].link);
		expect(spent.status).toBe(410);
		// An invalid address: the custom sign-in page, with the issuer's 400
		const csrf = hidden(await (await browser.get('/sign-in')).text(), 'csrf');
		const invalid = await browser.post('/sign-in', { csrf, email: 'nope' });
		expect(invalid.status).toBe(400);
		expect(await invalid.clone().text()).toMatch(/my sign-in.*Enter a valid email address/);

		const titles = await Promise.all(seen.map(async (r) => /<title>([^<]*)/.exec(await r.text())?.[1]));
		expect(new Set(titles)).toEqual(new Set(['my sign-in', 'my inbox', 'my consent', 'my message']));
		for (const res of seen) {
			expect(res.headers.get('cache-control')).toBe('no-store');
			expect(res.headers.get('x-frame-options')).toBe('DENY');
			expect(res.headers.get('content-security-policy')).toBe(DEFAULT_CSP);
		}
	});

	it('still answers "check your inbox" when a custom mail template throws', async () => {
		const quiet = vi.spyOn(console, 'error').mockImplementation(() => {});
		const c = await testIssuer(db, {
			pages: {
				mail: () => {
					throw new Error('template broke');
				},
			},
		});
		const browser = new Browser((r) => c.issuer.fetch(r));
		const csrf = hidden(await (await browser.get('/sign-in')).text(), 'csrf');
		const res = await browser.post('/sign-in', { csrf, email: 'ada@acme.test' });
		expect(res.status).toBe(200);
		expect(await res.text()).toMatch(/Check your inbox/);
		expect(c.mail).toHaveLength(0);
		quiet.mockRestore();
	});

	it("sends a custom csp, always with frame-ancestors 'none'", async () => {
		const c = await testIssuer(db, { csp: "default-src 'none'; img-src https://cdn.acme.test; style-src 'unsafe-inline';" });
		const res = await c.fetch(`${ISSUER_URL}/sign-in`);
		expect(res.headers.get('content-security-policy')).toBe("default-src 'none'; img-src https://cdn.acme.test; style-src 'unsafe-inline'; frame-ancestors 'none'");
		expect(res.headers.get('x-frame-options')).toBe('DENY');
	});
});

describe('the CLI', () => {
	it('knows the same issuer paths (the single layout checks app routes against them)', () => {
		expect(CLI_ISSUER_PATHS).toEqual(ISSUER_PATHS);
	});

	it("lists users with `builduo issuer users`' query", async () => {
		const { tokens } = await fullFlow(t);
		const { results } = await db.prepare(USERS_SQL).all<{ id: string; email: string; clients: number; blocked_at: number | null }>();
		expect(results).toEqual([expect.objectContaining({ id: claimsOf(tokens.body.access_token).sub, email: 'ada@acme.test', clients: 1, blocked_at: null })]);
	});

	it('blocks someone who never signed in, so they never can', async () => {
		for (const sql of revokeStatements('Bob@acme.test')) await db.prepare(sql).run();
		const browser = new Browser((r) => t.issuer.fetch(r));
		const html = await (await browser.get('/sign-in')).text();
		await browser.post('/sign-in', { email: 'bob@acme.test', csrf: hidden(html, 'csrf') });
		expect(t.mail).toHaveLength(0);
		expect(revokeStatements("x'; DROP TABLE users; --@a.b")).toBeNull();
	});
});

describe('blocked people', () => {
	it('lose refresh and sign-in after `builduo issuer revoke`', async () => {
		const { tokens, client, browser } = await fullFlow(t);
		// The statements the CLI sends through `wrangler d1 execute`
		for (const sql of revokeStatements('ada@acme.test')) await db.prepare(sql).run();
		expect((await exchange(t, { grant_type: 'refresh_token', refresh_token: tokens.body.refresh_token, client_id: client.client_id })).body.error).toBe('invalid_grant');
		const { challenge } = await pkce();
		const before = t.mail.length;
		const again = await browser.get(authorizeUrl({ client_id: client.client_id, code_challenge: challenge }));
		expect(again.headers.get('location')).toMatch(/^\/sign-in/);
		const html = await (await browser.get(again.headers.get('location')!)).text();
		await browser.post('/sign-in', { email: 'ada@acme.test', csrf: hidden(html, 'csrf'), request: hidden(html, 'request') });
		expect(t.mail.length).toBe(before);
	});
});
