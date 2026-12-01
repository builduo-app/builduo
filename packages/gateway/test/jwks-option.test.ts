/**
 * The `jwks` option (phase 4.1): the provider's keys handed to the gateway directly, for a
 * provider in the same worker. Tokens verify with no outbound request; the checks on issuer,
 * audience and expiry are unchanged; jwks and jwksUrl can't be combined.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createGatewayWorker, type GatewayEnv } from '../src/worker.js';
import { createGateway } from '../src/core.js';
import { clearJwksCache, type JwkSet } from '../src/jwks.js';
import { mockProvider, type MockProvider } from './mock-oidc.js';

const APP_URL = 'https://tools.example.test';
const SECRET = 'j'.repeat(64);

let idp: MockProvider;
let keys: JwkSet;
let outbound: string[];

const env = (): GatewayEnv => ({
	OIDC_ISSUER: idp.issuer,
	PUBLIC_URL: APP_URL,
	BUILDUO_GATEWAY_SECRET: SECRET,
	APP: { fetch: async () => new Response('from the app') },
});

beforeAll(async () => {
	idp = await mockProvider('https://same-worker.example.test');
	keys = (await (await idp.handle(new Request(idp.jwksUrl)))!.json()) as JwkSet;
	vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
		outbound.push(String(input instanceof Request ? input.url : input));
		throw new Error('the gateway must not fetch anything here');
	});
});
afterAll(() => vi.restoreAllMocks());
beforeEach(() => {
	outbound = [];
	clearJwksCache();
});

const mcp = (worker: ReturnType<typeof createGatewayWorker>, token: string) =>
	worker.fetch(new Request(`${APP_URL}/mcp`, { method: 'POST', headers: { Authorization: `Bearer ${token}` }, body: '{}' }), env());

describe('the gateway with a jwks option', () => {
	it.each([
		['a sync function', () => keys],
		['an async function', async () => keys],
	])('verifies tokens against %s with no outbound request', async (_label, source) => {
		const worker = createGatewayWorker({ jwks: source });
		const res = await mcp(worker, await idp.token({ aud: APP_URL }));
		expect(res.status).toBe(200);
		expect(await res.text()).toBe('from the app');
		const es = await mcp(worker, await idp.token({ aud: APP_URL }, { alg: 'ES256' }));
		expect(es.status).toBe(200);
		expect(outbound).toEqual([]);
	});

	it('still checks the signature, issuer and audience', async () => {
		const worker = createGatewayWorker({ jwks: () => keys });
		expect((await mcp(worker, await idp.token({ aud: APP_URL }, { foreignKey: true }))).status).toBe(401);
		expect((await mcp(worker, await idp.token({ aud: APP_URL, iss: 'https://someone-else.test' }))).status).toBe(401);
		expect((await mcp(worker, await idp.token({ aud: 'https://other-app.test' }))).status).toBe(401);
		expect(outbound).toEqual([]);
	});

	it('answers 503 when the key source fails, never forwarding', async () => {
		const worker = createGatewayWorker({
			jwks: () => {
				throw new Error('no key configured');
			},
		});
		expect((await mcp(worker, await idp.token({ aud: APP_URL }))).status).toBe(503);
	});

	it('takes the key set itself in createGateway, and refuses jwks together with jwksUrl', async () => {
		const resolveApp = async () => ({ appUrl: APP_URL, mcpPath: '/mcp', secrets: [SECRET], tenant: 't', forward: async () => new Response('ok') });
		const gw = createGateway({ issuer: idp.issuer, jwks: keys, resolveApp });
		const res = await gw.fetch(new Request(`${APP_URL}/mcp`, { method: 'POST', headers: { Authorization: `Bearer ${await idp.token({ aud: APP_URL })}` } }));
		expect(res.status).toBe(200);
		expect(() => createGateway({ issuer: idp.issuer, jwks: keys, jwksUrl: idp.jwksUrl, resolveApp })).toThrow(/exactly one/);
		expect(() => createGateway({ issuer: idp.issuer, resolveApp })).toThrow(/exactly one/);
	});
});
