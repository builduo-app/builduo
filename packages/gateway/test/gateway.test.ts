import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import worker, { clearDiscoveryCache, type GatewayEnv } from '../src/worker.js';
import { clearJwksCache, KEYS_STALE_GRACE_MS, KEYS_TTL_MS, REFETCH_MIN_MS } from '../src/jwks.js';
import { verifyGatewayHeaders } from '../src/contract.js';
import { mockProvider, type MockProvider } from './mock-oidc.js';
import frameworkContract from '../../framework/src/gateway-contract.ts?raw';
import gatewayContract from '../src/contract.ts?raw';

/**
 * The standalone gateway at its boundary: a request into the worker's fetch, a mock OpenID
 * provider behind a fetch stub and a fake app behind the APP binding. The same assertions as
 * Builduo's dispatch-worker tests, against the public gateway and any OIDC provider.
 */
const APP_URL = 'https://tools.example.test';
const SECRET = 'g'.repeat(64);

let idp: MockProvider;
let forwarded: Request[];
let appResponse: (req: Request) => Response | Promise<Response>;

function env(overrides: Partial<GatewayEnv> = {}): GatewayEnv {
	return {
		OIDC_ISSUER: idp.issuer,
		OIDC_AUDIENCE: APP_URL,
		PUBLIC_URL: APP_URL,
		BUILDUO_GATEWAY_SECRET: SECRET,
		APP: {
			fetch: async (req: Request) => {
				forwarded.push(req.clone());
				return appResponse(req);
			},
		},
		...overrides,
	};
}

const call = (p: string, init: RequestInit = {}, e: GatewayEnv = env()) => worker.fetch(new Request(`${APP_URL}${p}`, init), e);

beforeAll(async () => {
	idp = await mockProvider();
});

beforeEach(() => {
	clearJwksCache();
	clearDiscoveryCache();
	idp.down = false;
	idp.jwksFetches = 0;
	forwarded = [];
	appResponse = () => Response.json({ jsonrpc: '2.0', id: 1, result: { tools: [] } });
	vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
		const req = input instanceof Request ? input : new Request(String(input), init);
		const res = await idp.handle(req);
		if (!res) throw new Error(`unexpected fetch ${req.url}`);
		return res;
	});
});

afterEach(() => {
	vi.restoreAllMocks();
	vi.useRealTimers();
});

describe('configuration', () => {
	it('says what is missing instead of forwarding', async () => {
		const res = await call('/mcp', {}, env({ OIDC_ISSUER: undefined }));
		expect(res.status).toBe(500);
		expect(await res.json()).toMatchObject({ error: 'gateway_not_configured', error_description: 'OIDC_ISSUER is not set' });
		const short = await call('/mcp', {}, env({ BUILDUO_GATEWAY_SECRET: 'short' }));
		expect(short.status).toBe(500);
		expect(forwarded).toHaveLength(0);
	});

	it('ships the same contract as the framework (run `pnpm run sync`)', () => {
		expect(gatewayContract.split('\n').slice(2).join('\n')).toBe(frameworkContract);
	});
});

describe('routing', () => {
	it('serves the protected-resource metadata itself, naming the provider and the app URL', async () => {
		const res = await call('/.well-known/oauth-protected-resource', {}, env({ OIDC_REQUIRED_SCOPE: 'mcp:tools' }));
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({
			resource: APP_URL,
			authorization_servers: [idp.issuer],
			bearer_methods_supported: ['header'],
			scopes_supported: ['mcp:tools'],
			resource_name: APP_URL,
		});
		expect(forwarded).toHaveLength(0);
	});

	it('passes other paths through with their auth intact but without client X-Builduo-* headers', async () => {
		const res = await call('/api/things', { headers: { Authorization: 'Bearer app-own', 'X-Builduo-User-Id': 'forged' } });
		expect(res.status).toBe(200);
		expect(forwarded[0].headers.get('authorization')).toBe('Bearer app-own');
		expect(forwarded[0].headers.get('x-builduo-user-id')).toBeNull();
	});

	it('never forwards platform-internal /__ paths', async () => {
		for (const p of ['/__jobs', '/__JOBS', '/__jobs/x']) {
			expect((await call(p, { method: 'POST' })).status).toBe(404);
		}
		expect(forwarded).toHaveLength(0);
	});

	it('forwards to UPSTREAM_URL when the app runs elsewhere', async () => {
		const upstream: string[] = [];
		vi.mocked(globalThis.fetch).mockImplementation(async (input, init) => {
			const req = input instanceof Request ? input : new Request(String(input), init);
			const res = await idp.handle(req);
			if (res) return res;
			upstream.push(req.url);
			return new Response('ok');
		});
		const res = await call('/health?x=1', {}, env({ APP: undefined, UPSTREAM_URL: 'http://127.0.0.1:8788/' }));
		expect(res.status).toBe(200);
		expect(upstream).toEqual(['http://127.0.0.1:8788/health?x=1']);
	});
});

describe('MCP path authentication', () => {
	it('forwards a valid token with signed identity headers and nothing the client sent', async () => {
		const token = await idp.token({ aud: APP_URL, scope: 'openid mcp:tools', azp: 'claude' });
		const res = await call('/mcp', {
			method: 'POST',
			headers: {
				Authorization: `Bearer ${token}`,
				Cookie: 'session=1',
				'X-Builduo-User-Id': 'forged',
				'X-Builduo-User-Email': 'evil@example.test',
				'Content-Type': 'application/json',
			},
			body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
		});
		expect(res.status).toBe(200);
		const req = forwarded[0];
		expect(req.headers.get('authorization')).toBeNull();
		expect(req.headers.get('cookie')).toBeNull();
		const identity = await verifyGatewayHeaders(req.headers, { method: 'POST', path: '/mcp' }, [SECRET]);
		expect(identity).toEqual({
			id: 'user-123',
			email: 'ada@example.test',
			name: 'Ada',
			scopes: ['openid', 'mcp:tools'],
			tenant: 'default',
			clientId: 'claude',
		});
		expect(await req.text()).toContain('tools/list');
	});

	it('accepts ES256 tokens, `scp` arrays and an array audience', async () => {
		const token = await idp.token({ aud: ['other', APP_URL], scp: ['mcp:tools'] }, { alg: 'ES256' });
		const res = await call('/mcp', { method: 'POST', headers: { Authorization: `Bearer ${token}` }, body: '{}' }, env({ OIDC_REQUIRED_SCOPE: 'mcp:tools', TENANT: 'acme' }));
		expect(res.status).toBe(200);
		const identity = await verifyGatewayHeaders(forwarded[0].headers, { method: 'POST', path: '/mcp' }, [SECRET]);
		expect(identity.scopes).toEqual(['mcp:tools']);
		expect(identity.tenant).toBe('acme');
	});

	it('answers 401 with the metadata pointer when there is no token', async () => {
		const res = await call('/mcp', { method: 'POST', body: '{}' });
		expect(res.status).toBe(401);
		expect(res.headers.get('www-authenticate')).toBe(`Bearer resource_metadata="${APP_URL}/.well-known/oauth-protected-resource"`);
		expect(forwarded).toHaveLength(0);
	});

	const bad: [string, () => Promise<string>, Partial<GatewayEnv>?][] = [
		['the wrong audience', () => idp.token({ aud: 'https://elsewhere.test' })],
		['the wrong issuer', () => idp.token({ aud: APP_URL, iss: 'https://evil.test' })],
		['an expiry in the past', () => idp.token({ aud: APP_URL, exp: Math.floor(Date.now() / 1000) - 120 })],
		['a missing required scope', () => idp.token({ aud: APP_URL, scope: 'openid' }), { OIDC_REQUIRED_SCOPE: 'mcp:tools' }],
		['an unknown key', () => idp.token({ aud: APP_URL }, { kid: 'nope' })],
		['a tampered payload', async () => {
			const [h, , s] = (await idp.token({ aud: APP_URL })).split('.');
			return `${h}.${btoa(JSON.stringify({ iss: idp.issuer, aud: APP_URL, sub: 'admin', exp: 9e9 })).replace(/=+$/, '')}.${s}`;
		}],
		['garbage', async () => 'not-a-jwt'],
	];
	for (const [label, make, extra] of bad) {
		it(`rejects a token with ${label} (401, invalid_token)`, async () => {
			const res = await call('/mcp', { method: 'POST', headers: { Authorization: `Bearer ${await make()}` }, body: '{}' }, env(extra));
			expect(res.status).toBe(401);
			expect(res.headers.get('www-authenticate')).toContain('error="invalid_token"');
			expect(forwarded).toHaveLength(0);
		});
	}

	it('finds the JWKS through OpenID discovery and uses OIDC_JWKS_URL when given', async () => {
		const token = await idp.token({ aud: APP_URL });
		expect((await call('/mcp', { method: 'POST', headers: { Authorization: `Bearer ${token}` }, body: '{}' })).status).toBe(200);
		clearJwksCache();
		const direct = await call('/mcp', { method: 'POST', headers: { Authorization: `Bearer ${token}` }, body: '{}' }, env({ OIDC_JWKS_URL: idp.jwksUrl }));
		expect(direct.status).toBe(200);
	});

	it('fails closed (503) when the provider cannot be reached', async () => {
		idp.down = true;
		const res = await call('/mcp', { method: 'POST', headers: { Authorization: `Bearer ${await idp.token({ aud: APP_URL })}` }, body: '{}' });
		expect(res.status).toBe(503);
		expect(forwarded).toHaveLength(0);
	});
});

describe('access lists', () => {
	const tokenFor = (claims: Record<string, unknown>) => idp.token({ aud: APP_URL, ...claims });
	const statusFor = async (claims: Record<string, unknown>, lists: Partial<GatewayEnv>) =>
		(await call('/mcp', { method: 'POST', headers: { Authorization: `Bearer ${await tokenFor(claims)}` }, body: '{}' }, env(lists))).status;

	it('admits listed emails, domains and subjects, and refuses others with 403', async () => {
		expect(await statusFor({ email: 'ada@example.test' }, { ALLOWED_EMAILS: 'ADA@example.test' })).toBe(200);
		expect(await statusFor({ email: 'bob@corp.test' }, { ALLOWED_EMAIL_DOMAINS: '@corp.test' })).toBe(200);
		expect(await statusFor({ sub: 'svc-1', email: undefined }, { ALLOWED_SUBJECTS: 'svc-1' })).toBe(200);
		expect(await statusFor({ email: 'eve@else.test' }, { ALLOWED_EMAILS: 'ada@example.test', ALLOWED_EMAIL_DOMAINS: 'corp.test' })).toBe(403);
	});

	it('ignores an email the provider says is unverified', async () => {
		expect(await statusFor({ email: 'ada@example.test', email_verified: false }, { ALLOWED_EMAILS: 'ada@example.test' })).toBe(403);
	});
});

describe('tool-call logging hook', () => {
	it('logs one line per tool call when LOG_TOOL_CALLS is on, without inputs', async () => {
		const lines: string[] = [];
		vi.spyOn(console, 'log').mockImplementation((line: string) => void lines.push(line));
		appResponse = () => Response.json({ jsonrpc: '2.0', id: 7, result: { content: [], isError: true } });
		const waits: Promise<unknown>[] = [];
		await worker.fetch(
			new Request(`${APP_URL}/mcp`, {
				method: 'POST',
				headers: { Authorization: `Bearer ${await idp.token({ aud: APP_URL })}` },
				body: JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'add_invoice', arguments: { secret: 'x' } } }),
			}),
			env({ LOG_TOOL_CALLS: 'true' }),
			{ waitUntil: (p) => void waits.push(p) },
		);
		await Promise.all(waits);
		expect(lines).toHaveLength(1);
		expect(JSON.parse(lines[0])).toMatchObject({ event: 'tool_call', tool: 'add_invoice', status: 'error', sub: 'user-123' });
		expect(lines[0]).not.toContain('secret');
	});
});

describe('JWKS outages (fail closed after a bounded grace period)', () => {
	const mcp = async () => call('/mcp', { method: 'POST', headers: { Authorization: `Bearer ${await idp.token({ aud: APP_URL })}` }, body: '{}' }, env({ OIDC_JWKS_URL: idp.jwksUrl }));

	it('keeps serving cached keys within the grace period, then fails closed, then recovers', async () => {
		const start = Date.now();
		vi.useFakeTimers({ toFake: ['Date'] });
		vi.setSystemTime(start);
		expect((await mcp()).status).toBe(200);
		idp.down = true;

		vi.setSystemTime(start + KEYS_TTL_MS + 1);
		expect((await mcp()).status).toBe(200);
		const fetches = idp.jwksFetches;
		expect((await mcp()).status).toBe(200);
		expect(idp.jwksFetches).toBe(fetches); // no refetch on every request

		vi.setSystemTime(start + KEYS_STALE_GRACE_MS + REFETCH_MIN_MS + 1);
		expect((await mcp()).status).toBe(503);

		idp.down = false;
		vi.setSystemTime(start + KEYS_STALE_GRACE_MS + 3 * REFETCH_MIN_MS);
		expect((await mcp()).status).toBe(200);
	});
});
