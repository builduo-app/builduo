import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import worker, { clearDiscoveryCache, type GatewayEnv } from '../src/worker.js';
import { clearJwksCache } from '../src/jwks.js';
import { verifyGatewayHeaders } from '../src/contract.js';
import { mockProvider, type MockProvider } from './mock-oidc.js';
import { gatewayConformance } from './conformance.js';
import frameworkContract from '../../framework/src/gateway-contract.ts?raw';
import gatewayContract from '../src/contract.ts?raw';

/**
 * The standalone gateway at its boundary: a request into the worker's fetch, a mock OpenID
 * provider behind a fetch stub and a fake app behind the APP binding. The shared conformance
 * suite (the same assertions Builduo's dispatch worker runs) plus what is specific to this worker:
 * configuration, OpenID discovery, ES256, access lists and the logging hook.
 */
const APP_URL = 'https://tools.example.test';
const SECRET = 'g'.repeat(64);

let idp: MockProvider;
let forwarded: Request[];
let appResponse: (req: Request) => Response | Promise<Response>;
let toolScopes: string | undefined;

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
	vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
		const req = input instanceof Request ? input : new Request(String(input), init);
		const res = await idp.handle(req);
		if (!res) throw new Error(`unexpected fetch ${req.url}`);
		return res;
	});
});

afterAll(() => {
	vi.restoreAllMocks();
});

function reset() {
	clearJwksCache();
	clearDiscoveryCache();
	idp.down = false;
	idp.jwksFetches = 0;
	forwarded = [];
	toolScopes = undefined;
	appResponse = () => Response.json({ jsonrpc: '2.0', id: 1, result: { tools: [] } });
}

describe('several first requests at once', () => {
	let token: string;
	let answer: MockProvider['handle'];
	beforeEach(async () => {
		reset();
		token = await idp.token({ aud: APP_URL });
		// As slow as a real provider, so the requests overlap
		answer = idp.handle;
		idp.handle = async (request) => {
			await new Promise((resolve) => setTimeout(resolve, 20));
			return answer(request);
		};
	});
	afterEach(() => {
		idp.handle = answer;
	});
	const list = async () => {
		const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
		return (await call('/mcp', { method: 'POST', headers, body: '{"jsonrpc":"2.0","id":1,"method":"tools/list"}' }, env({ OIDC_JWKS_URL: idp.jwksUrl }))).status;
	};

	it('answers them all while the signing keys are still being fetched', async () => {
		expect(await Promise.all([list(), list(), list()])).toEqual([200, 200, 200]);
		const fetches = idp.jwksFetches;
		expect(await Promise.all([list(), list()])).toEqual([200, 200]);
		expect(idp.jwksFetches).toBe(fetches);
	});

	it('still backs off once a fetch has failed', async () => {
		idp.down = true;
		expect(await Promise.all([list(), list()])).toEqual([503, 503]);
		const fetches = idp.jwksFetches;
		expect(await list()).toBe(503);
		expect(idp.jwksFetches).toBe(fetches);
	});
});

describe('the standalone gateway', () => {
	gatewayConformance(
		{
			appUrl: APP_URL,
			get issuer() {
				return idp.issuer;
			},
			scope: 'mcp:tools',
			secret: SECRET,
			identity: { userId: 'user-123', email: 'ada@example.test', name: 'Ada', scopes: 'openid mcp:tools', tenant: 'default', clientId: 'claude' },
			reset,
			call: (p, init) => call(p, init, env({ OIDC_REQUIRED_SCOPE: 'mcp:tools', OIDC_JWKS_URL: idp.jwksUrl, TOOL_SCOPES: toolScopes })),
			setToolScopes: (map) => {
				toolScopes = JSON.stringify(map);
			},
			forwarded: () => forwarded,
			setAppResponse: (answer) => {
				appResponse = answer;
			},
			token: (claims = {}, opts = {}) => idp.token({ aud: APP_URL, scope: 'openid mcp:tools', azp: 'claude', ...claims }, opts),
			setJwksAvailable: (available) => {
				idp.down = !available;
			},
			jwksFetches: () => idp.jwksFetches,
		},
		{ describe, it, expect, beforeEach, afterEach, vi },
	);
});

describe('configuration', () => {
	beforeEach(reset);

	it('says what is missing instead of forwarding', async () => {
		const res = await call('/mcp', {}, env({ OIDC_ISSUER: undefined }));
		expect(res.status).toBe(500);
		expect(await res.json()).toMatchObject({ error: 'gateway_not_configured', error_description: 'OIDC_ISSUER is not set' });
		const short = await call('/mcp', {}, env({ BUILDUO_GATEWAY_SECRET: 'short' }));
		expect(short.status).toBe(500);
		expect(forwarded).toHaveLength(0);
	});

	it('refuses a TOOL_SCOPES that is not a map of tool to scope lists', async () => {
		for (const bad of ['{', '[]', '{"a":"x"}', '{"a":[1]}']) {
			const res = await call('/mcp', {}, env({ TOOL_SCOPES: bad }));
			expect(res.status, bad).toBe(500);
		}
		expect(forwarded).toHaveLength(0);
	});

	it('ships the same contract as the framework (run `pnpm run sync`)', () => {
		expect(gatewayContract.split('\n').slice(2).join('\n')).toBe(frameworkContract);
	});

	it('forwards to UPSTREAM_URL when the app runs elsewhere', async () => {
		const upstream: string[] = [];
		vi.mocked(globalThis.fetch).mockImplementationOnce(async (input, init) => {
			const req = input instanceof Request ? input : new Request(String(input), init);
			upstream.push(req.url);
			return new Response('ok');
		});
		const res = await call('/health?x=1', {}, env({ APP: undefined, UPSTREAM_URL: 'http://127.0.0.1:8788/' }));
		expect(res.status).toBe(200);
		expect(upstream).toEqual(['http://127.0.0.1:8788/health?x=1']);
	});
});

describe('OpenID providers', () => {
	beforeEach(reset);
	const mcp = async (token: string, e: GatewayEnv = env()) => call('/mcp', { method: 'POST', headers: { Authorization: `Bearer ${token}` }, body: '{}' }, e);

	it('accepts ES256 tokens, `scp` arrays and an array audience', async () => {
		const token = await idp.token({ aud: ['other', APP_URL], scp: ['mcp:tools'] }, { alg: 'ES256' });
		const res = await mcp(token, env({ OIDC_REQUIRED_SCOPE: 'mcp:tools', TENANT: 'acme' }));
		expect(res.status).toBe(200);
		const identity = await verifyGatewayHeaders(forwarded[0].headers, { method: 'POST', path: '/mcp' }, [SECRET]);
		expect(identity.scopes).toEqual(['mcp:tools']);
		expect(identity.tenant).toBe('acme');
	});

	it('finds the JWKS through OpenID discovery when OIDC_JWKS_URL is unset', async () => {
		expect((await mcp(await idp.token({ aud: APP_URL }))).status).toBe(200);
		expect(idp.jwksFetches).toBe(1);
	});

	it('never signs an email the provider says is unverified', async () => {
		expect((await mcp(await idp.token({ aud: APP_URL, email: 'ceo@victim.test', email_verified: false }))).status).toBe(200);
		const identity = await verifyGatewayHeaders(forwarded[0].headers, { method: 'POST', path: '/mcp' }, [SECRET]);
		expect(identity.id).toBe('user-123');
		expect(identity.email).toBe('');
		expect(forwarded[0].headers.get('x-builduo-user-email')).toBe('');
	});
});

describe('access lists', () => {
	beforeEach(reset);
	const statusFor = async (claims: Record<string, unknown>, lists: Partial<GatewayEnv>) =>
		(await call('/mcp', { method: 'POST', headers: { Authorization: `Bearer ${await idp.token({ aud: APP_URL, ...claims })}` }, body: '{}' }, env(lists))).status;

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
	beforeEach(reset);

	it('logs one line per tool call when LOG_TOOL_CALLS is on, without inputs', async () => {
		const lines: string[] = [];
		const log = vi.spyOn(console, 'log').mockImplementation((line: string) => void lines.push(line));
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
		log.mockRestore();
		expect(lines).toHaveLength(1);
		expect(JSON.parse(lines[0])).toMatchObject({ event: 'tool_call', tool: 'add_invoice', status: 'error', sub: 'user-123' });
		expect(lines[0]).not.toContain('secret');
	});
});
