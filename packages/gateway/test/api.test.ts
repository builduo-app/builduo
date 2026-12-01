import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createGateway, type ApiCallEvent, type GatewayApp, type GatewayApiRoute, type ToolCallBlock } from '../src/core.js';
import { BUILDUO_PRINCIPAL, verifyGatewayHeaders } from '../src/contract.js';
import { clearJwksCache } from '../src/jwks.js';
import { matchRoute, originAllowed } from '../src/api.js';
import { mockProvider, type MockProvider } from './mock-oidc.js';

/**
 * The API path (D39, contract §5.7–5.8): the app's HTTP routes are guarded like /mcp. Every
 * caller is checked here (OAuth tokens, Builduo API tokens, Builduo's admin channel), the app
 * only ever sees signed identity, CORS is per origin and never `*`, and each request that
 * reaches the app is recorded once.
 */
const APP_URL = 'https://invoices.example.test';
const SECRET = 'h'.repeat(64);
const TENANT = 'project-1';
const OWNER = 'ps_owner';

const ROUTES: GatewayApiRoute[] = [
	{ method: 'GET', path: '/api/invoices', public: false, tool: 'list_invoices', scopes: [] },
	{ method: 'POST', path: '/api/invoices', public: false, tool: 'add_invoice', scopes: ['invoices:write'] },
	{ method: 'GET', path: '/api/invoices/{id}', public: false, scopes: [] },
	{ method: 'GET', path: '/api/invoices/overdue', public: false, tool: 'list_overdue', scopes: [] },
	{ method: 'POST', path: '/api/hooks/telegram', public: true, scopes: [] },
];

let idp: MockProvider;
let apiKeys: MockProvider;
let forwarded: Request[];
let records: ApiCallEvent<GatewayApp>[];
let block: ToolCallBlock | null;
let denied: Set<string>;
let limited: boolean;
let grants: Record<string, string[]> | null;
let activeTokens: Set<string>;
let withApi: boolean;
let withAdmin: boolean;

function gateway() {
	const app: GatewayApp = {
		appUrl: APP_URL,
		mcpPath: '/mcp',
		secrets: [SECRET],
		tenant: TENANT,
		forward: async (req) => {
			forwarded.push(req.clone());
			// The app sends its own (permissive) CORS: the gateway must replace it on /api
			return Response.json({ ok: true }, { headers: { 'Access-Control-Allow-Origin': '*' } });
		},
		...(withApi ? { api: { path: '/api', origins: ['https://web.example.test', 'http://localhost:*'], routes: ROUTES } } : {}),
	};
	return createGateway({
		issuer: idp.issuer,
		jwksUrl: idp.jwksUrl,
		scope: 'mcp:tools',
		tokenUse: 'oauth',
		tenantClaim: 'tenant',
		audienceArray: false,
		resolveApp: async () => app,
		admit: (_app, claims) => {
			if (denied.has(claims.sub)) return Response.json({ error: 'forbidden', error_description: "You don't have access to this app" }, { status: 403 });
			if (limited) return Response.json({ error: 'rate_limited', error_description: 'Too many calls' }, { status: 429, headers: { 'Retry-After': '60' } });
			return null;
		},
		admitPublic: () => (limited ? Response.json({ error: 'rate_limited', error_description: 'Too many calls' }, { status: 429 }) : null),
		currentScopes: (_app, claims) => (grants ? (grants[claims.sub] ?? []) : null),
		blockToolCalls: () => block,
		apiTokens: { jwksUrl: apiKeys.jwksUrl, allowed: (_app, jti) => activeTokens.has(jti) },
		...(withAdmin ? { admin: {} } : {}),
		onApiCall: async (event) => {
			records.push(event);
		},
	});
}

const userToken = (claims: Record<string, unknown> = {}) =>
	idp.token({ aud: APP_URL, scope: 'mcp:tools', token_use: 'oauth', tenant: TENANT, sub: 'ps_ana', client_id: 'web-1', ...claims });
const apiToken = (claims: Record<string, unknown> = {}) =>
	apiKeys.token({ aud: APP_URL, token_use: 'api', tenant: TENANT, sub: OWNER, jti: 'tok-1', exp: undefined, ...claims });
const adminToken = (claims: Record<string, unknown> = {}) =>
	idp.token({ aud: APP_URL, token_use: 'admin', tenant: TENANT, sub: 'builduo-user-9', ...claims });

async function call(path: string, init: RequestInit & { token?: string; origin?: string } = {}) {
	const headers = new Headers(init.headers);
	if (init.token) headers.set('Authorization', `Bearer ${init.token}`);
	if (init.origin) headers.set('Origin', init.origin);
	return gateway().fetch(new Request(`${APP_URL}${path}`, { ...init, headers }));
}

async function signedIdentity(req: Request, principal?: string) {
	return verifyGatewayHeaders(req.headers, { method: req.method, path: new URL(req.url).pathname }, [SECRET], Date.now(), principal);
}

beforeAll(async () => {
	idp = await mockProvider('https://builduo.example.test');
	apiKeys = await mockProvider('https://builduo.example.test', {}, { jwksPath: '/.well-known/api-token-jwks.json', rsaKid: 'api-token-key-1' });
	vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
		const req = input instanceof Request ? input : new Request(String(input), init);
		const res = (await idp.handle(req)) ?? (await apiKeys.handle(req));
		if (!res) throw new Error(`unexpected fetch ${req.url}`);
		return res;
	});
});

afterAll(() => {
	vi.restoreAllMocks();
});

beforeEach(() => {
	clearJwksCache();
	forwarded = [];
	records = [];
	block = null;
	denied = new Set();
	limited = false;
	grants = null;
	activeTokens = new Set(['tok-1']);
	withApi = true;
	withAdmin = true;
});

describe('API path: sign-in', () => {
	it('refuses a request without a token with the challenge, in the error envelope', async () => {
		const res = await call('/api/invoices');
		expect(res.status).toBe(401);
		expect(await res.json()).toMatchObject({ error: 'UNAUTHORIZED' });
		expect(res.headers.get('www-authenticate')).toBe(`Bearer resource_metadata="${APP_URL}/.well-known/oauth-protected-resource"`);
		expect(forwarded).toHaveLength(0);
		expect(records).toHaveLength(0);
	});

	it('forwards a valid token with signed identity, minus the token and anything forged', async () => {
		const res = await call('/api/invoices?unpaidOnly=true', {
			token: await userToken(),
			headers: { 'X-Builduo-User-Id': 'ps_mallory', 'X-Builduo-Principal': 'builduo', Cookie: 'a=b' },
		});
		expect(res.status).toBe(200);
		const fwd = forwarded[0];
		expect(fwd.headers.get('authorization')).toBeNull();
		expect(fwd.headers.get('cookie')).toBeNull();
		expect(fwd.headers.get('x-builduo-principal')).toBeNull();
		const who = await signedIdentity(fwd);
		expect(who).toMatchObject({ id: 'ps_ana', tenant: TENANT, clientId: 'web-1', scopes: ['mcp:tools'] });
		expect(records).toHaveLength(1);
		expect(records[0]).toMatchObject({ sub: 'ps_ana', clientId: 'web-1', method: 'GET', route: '/api/invoices', tool: 'list_invoices' });
	});

	it('refuses tokens for another app, another tenant, or of another kind', async () => {
		for (const token of [
			await userToken({ aud: 'https://other.example.test' }),
			await userToken({ tenant: 'project-2' }),
			await userToken({ token_use: 'admin' }),
		]) {
			const res = await call('/api/invoices', { token });
			expect(res.status).toBe(401);
			expect(res.headers.get('www-authenticate')).toMatch(/error="invalid_token"/);
		}
		expect(forwarded).toHaveLength(0);
	});

	it("applies access mode and rate limits, in the API's envelope", async () => {
		denied.add('ps_ana');
		const forbidden = await call('/api/invoices', { token: await userToken() });
		expect(forbidden.status).toBe(403);
		expect(await forbidden.json()).toEqual({ error: 'FORBIDDEN', message: "You don't have access to this app" });

		denied.clear();
		limited = true;
		const slow = await call('/api/invoices', { token: await userToken() });
		expect(slow.status).toBe(429);
		expect(((await slow.json()) as any).error).toBe('RATE_LIMITED');
		expect(slow.headers.get('retry-after')).toBe('60');
		expect(forwarded).toHaveLength(0);
		expect(records).toHaveLength(0);
	});

	it('refuses with 402 while usage is blocked, without reaching the app', async () => {
		block = { code: 'USAGE_LIMIT_REACHED', message: 'The owner can raise the cap at https://builduo.test/usage' };
		const res = await call('/api/invoices', { token: await userToken() });
		expect(res.status).toBe(402);
		expect(await res.json()).toEqual({ error: 'USAGE_LIMIT_REACHED', message: block.message });
		const hook = await call('/api/hooks/telegram', { method: 'POST', body: '{}' });
		expect(hook.status).toBe(402);
		expect(forwarded).toHaveLength(0);
		expect(records).toHaveLength(0);
	});

	it("enforces a route's scopes, narrowed to what the caller holds now", async () => {
		const without = await call('/api/invoices', { method: 'POST', body: '{}', token: await userToken() });
		expect(without.status).toBe(403);
		expect(((await without.json()) as any).error).toBe('INSUFFICIENT_SCOPE');
		expect(without.headers.get('www-authenticate')).toMatch(/insufficient_scope.*scope="mcp:tools invoices:write"/);

		const token = await userToken({ scope: 'mcp:tools invoices:write' });
		grants = { ps_ana: [] };
		expect((await call('/api/invoices', { method: 'POST', body: '{}', token })).status).toBe(403);

		grants = { ps_ana: ['invoices:write'] };
		const ok = await call('/api/invoices', { method: 'POST', body: '{}', token });
		expect(ok.status).toBe(200);
		expect((await signedIdentity(forwarded[0])).scopes).toEqual(['mcp:tools', 'invoices:write']);
		expect(records.map((r) => r.tool)).toEqual(['add_invoice']);
	});
});

describe('API path: Builduo API tokens', () => {
	it("are verified here and signed as their creator, with the creator's current grants", async () => {
		grants = { [OWNER]: ['invoices:write'] };
		const res = await call('/api/invoices', { method: 'POST', body: '{}', token: await apiToken() });
		expect(res.status).toBe(200);
		const who = await signedIdentity(forwarded[0]);
		expect(who).toMatchObject({ id: OWNER, clientId: 'api-token:tok-1', scopes: ['invoices:write'] });
		expect(forwarded[0].headers.get('authorization')).toBeNull();
		expect(records[0]).toMatchObject({ sub: OWNER, clientId: 'api-token:tok-1' });
	});

	it('stop working once revoked, and are refused for another app or tenant', async () => {
		activeTokens.clear();
		expect((await call('/api/invoices', { token: await apiToken() })).status).toBe(401);
		activeTokens.add('tok-1');
		expect((await call('/api/invoices', { token: await apiToken({ aud: 'https://other.example.test' }) })).status).toBe(401);
		expect((await call('/api/invoices', { token: await apiToken({ tenant: 'project-2' }) })).status).toBe(401);
		expect((await call('/api/invoices', { token: await apiToken({ token_use: 'oauth' }) })).status).toBe(401);
		expect(forwarded).toHaveLength(0);
	});

	it('get the access mode like anyone else', async () => {
		denied.add(OWNER);
		expect((await call('/api/invoices', { token: await apiToken() })).status).toBe(403);
	});
});

describe('API path: routes', () => {
	it('serves public routes without a token or identity, and records them', async () => {
		const res = await call('/api/hooks/telegram', { method: 'POST', body: '{"update_id":1}', headers: { 'X-Builduo-User-Id': 'ps_mallory', Authorization: 'Bearer junk' } });
		expect(res.status).toBe(200);
		expect(forwarded[0].headers.get('x-builduo-user-id')).toBeNull();
		expect(forwarded[0].headers.get('x-builduo-gateway-signature')).toBeNull();
		expect(forwarded[0].headers.get('authorization')).toBeNull();
		expect(records[0]).toMatchObject({ sub: '', route: '/api/hooks/telegram', tool: 'POST /api/hooks/telegram' });

		limited = true;
		expect((await call('/api/hooks/telegram', { method: 'POST', body: '{}' })).status).toBe(429);
	});

	it('matches templates, preferring literal segments, and records the template, never the path', async () => {
		await call('/api/invoices/42?full=1', { token: await userToken() });
		await call('/api/invoices/overdue', { token: await userToken() });
		expect(records.map((r) => [r.route, r.tool])).toEqual([
			['/api/invoices/{id}', 'GET /api/invoices/{id}'],
			['/api/invoices/overdue', 'list_overdue'],
		]);
		expect(matchRoute(ROUTES, 'DELETE', '/api/invoices/1')).toBeNull();
	});

	it('still needs a token on unknown paths, forwards them and does not record them', async () => {
		expect((await call('/api/nothing')).status).toBe(401);
		expect((await call('/api/nothing', { token: await userToken() })).status).toBe(200);
		expect(forwarded).toHaveLength(1);
		expect(records).toHaveLength(0);
	});

	it('answers 404 when the app publishes no API yet', async () => {
		withApi = false;
		const res = await call('/api/invoices', { token: await userToken() });
		expect(res.status).toBe(404);
		expect(((await res.json()) as any).error).toBe('NOT_FOUND');
		expect(forwarded).toHaveLength(0);
	});
});

describe('API path: CORS', () => {
	it('answers preflight for allowed origins only, never forwarding or recording it', async () => {
		const ok = await call('/api/invoices', { method: 'OPTIONS', origin: 'https://web.example.test' });
		expect(ok.status).toBe(204);
		expect(ok.headers.get('access-control-allow-origin')).toBe('https://web.example.test');
		expect(ok.headers.get('access-control-allow-headers')).toBe('Authorization, Content-Type');
		expect(ok.headers.get('vary')).toMatch(/Origin/);
		expect(ok.headers.get('access-control-allow-credentials')).toBeNull();

		const no = await call('/api/invoices', { method: 'OPTIONS', origin: 'https://evil.example.test' });
		expect(no.status).toBe(403);
		expect(no.headers.get('access-control-allow-origin')).toBeNull();
		expect(forwarded).toHaveLength(0);
		expect(records).toHaveLength(0);
	});

	it("replaces the app's CORS headers: the origin when allowed, nothing otherwise, never *", async () => {
		const token = await userToken();
		const allowed = await call('/api/invoices', { token, origin: 'http://localhost:5173' });
		expect(allowed.headers.get('access-control-allow-origin')).toBe('http://localhost:5173');
		const other = await call('/api/invoices', { token, origin: 'https://evil.example.test' });
		expect(other.status).toBe(200);
		expect(other.headers.get('access-control-allow-origin')).toBeNull();
		const refused = await call('/api/invoices', { origin: 'https://web.example.test' });
		expect(refused.status).toBe(401);
		expect(refused.headers.get('access-control-allow-origin')).toBe('https://web.example.test');
		expect(refused.headers.get('access-control-expose-headers')).toMatch(/WWW-Authenticate/);
		for (const res of [allowed, other, refused]) expect(res.headers.get('access-control-allow-origin')).not.toBe('*');
	});

	it('takes origins exactly, plus any localhost port for the dev entry', () => {
		const origins = ['https://web.example.test', 'http://localhost:*'];
		expect(originAllowed(origins, 'https://web.example.test')).toBe(true);
		expect(originAllowed(origins, 'https://web.example.test:8443')).toBe(false);
		expect(originAllowed(origins, 'http://web.example.test')).toBe(false);
		expect(originAllowed(origins, 'http://localhost')).toBe(true);
		expect(originAllowed(origins, 'http://localhost:3000')).toBe(true);
		expect(originAllowed(origins, 'https://localhost:3000')).toBe(false);
		expect(originAllowed(origins, 'http://localhost.evil.test')).toBe(false);
		expect(originAllowed(['https://web.example.test'], 'http://localhost:3000')).toBe(false);
	});
});

describe("Builduo's admin channel", () => {
	it('accepts only an admin token, signing the builduo principal', async () => {
		const res = await call('/api/external/tools', { token: await adminToken(), origin: 'https://web.example.test' });
		expect(res.status).toBe(200);
		expect(res.headers.get('access-control-allow-origin')).toBeNull();
		const fwd = forwarded[0];
		expect(fwd.headers.get('authorization')).toBeNull();
		expect(await signedIdentity(fwd, BUILDUO_PRINCIPAL)).toMatchObject({ id: 'builduo-user-9', principal: BUILDUO_PRINCIPAL, tenant: TENANT });
		// A person's verifier refuses it: the principal can't pass as a person
		await expect(signedIdentity(fwd)).rejects.toThrow(/person/);
		expect(records).toHaveLength(0);
	});

	it('refuses OAuth tokens, API tokens, other audiences and no token', async () => {
		for (const token of [await userToken(), await apiToken(), await adminToken({ aud: 'https://other.example.test' }), await adminToken({ tenant: 'project-2' }), await adminToken({ tenant: undefined }), undefined]) {
			expect((await call('/api/external/tools', { token })).status).toBe(401);
		}
		expect(forwarded).toHaveLength(0);
	});

	it('does not exist where the deployment has no admin channel, even without an API', async () => {
		withAdmin = false;
		expect((await call('/api/external/tools', { token: await adminToken() })).status).toBe(404);
		withAdmin = true;
		withApi = false;
		expect((await call('/api/external/tools', { token: await adminToken() })).status).toBe(200);
	});

	it('signs people as v1 and principals as v2, so neither verifies as the other', async () => {
		await call('/api/invoices', { token: await userToken() });
		await expect(signedIdentity(forwarded[0], BUILDUO_PRINCIPAL)).rejects.toThrow(/Only builduo/);
	});
});
