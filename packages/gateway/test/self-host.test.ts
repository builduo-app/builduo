import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { AppBuilder, defineTools, tool } from '@buildee/framework';
import worker, { clearDiscoveryCache, clearRouteCache, type GatewayEnv } from '../src/worker.js';
import { clearJwksCache } from '../src/jwks.js';
import { mockProvider, type MockProvider } from './mock-oidc.js';

/**
 * Self-host smoke (spec "Testing Decisions"): a Buildee app behind the open-source gateway with a
 * mock OIDC provider, no Builduo anywhere. An MCP client discovers the provider from the app's
 * metadata, gets a token, lists and calls a tool; spoofed identity headers never reach the tool.
 */
const APP_URL = 'https://whoami.self-hosted.test';
const SECRET = 'h'.repeat(64);

const app = new AppBuilder().build({
	modules: [
		defineTools([
			tool({
				name: 'whoami',
				description: 'Who the gateway says is calling',
				input: z.object({}),
				handler: async (_input, ctx) => ({ id: ctx.user!.id, email: ctx.user!.email, tenant: ctx.tenant!.id }),
				route: { method: 'GET', path: '/whoami' },
			}),
		]),
	],
	features: { mcp: true, externalApi: true },
}).app;

const execCtx = { waitUntil: () => {}, passThroughOnException: () => {}, props: {} } as unknown as ExecutionContext;
let idp: MockProvider;
const outbound: string[] = [];

function gatewayEnv(): GatewayEnv {
	return {
		OIDC_ISSUER: idp.issuer,
		PUBLIC_URL: APP_URL,
		OIDC_REQUIRED_SCOPE: 'mcp:tools',
		TENANT: 'acme',
		CORS_ORIGINS: 'https://frontend.self-hosted.test',
		BUILDUO_GATEWAY_SECRET: SECRET,
		// The app's own env: only the shared secret. Not connected to Builduo.
		APP: { fetch: (req) => Promise.resolve(app.fetch(req, { BUILDUO_GATEWAY_SECRET: SECRET }, execCtx)) },
	};
}

const viaGateway = (url: string, init: RequestInit = {}) => worker.fetch(new Request(url, init), gatewayEnv());

beforeAll(async () => {
	idp = await mockProvider();
	clearJwksCache();
	clearDiscoveryCache();
	vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
		const req = input instanceof Request ? input : new Request(String(input), init);
		outbound.push(new URL(req.url).origin);
		const res = await idp.handle(req);
		if (res) return res;
		// The client side of the test talks to the gateway like any HTTP client would
		if (req.url.startsWith(APP_URL)) return worker.fetch(req, gatewayEnv());
		throw new Error(`unexpected fetch ${req.url}`);
	});
});

afterEach(() => {
	outbound.length = 0;
	clearRouteCache();
});

async function rpc(token: string, body: unknown, extra: Record<string, string> = {}) {
	const res = await fetch(`${APP_URL}/mcp`, {
		method: 'POST',
		headers: {
			Authorization: `Bearer ${token}`,
			'Content-Type': 'application/json',
			Accept: 'application/json, text/event-stream',
			...extra,
		},
		body: JSON.stringify(body),
	});
	const text = await res.text();
	const data = text.startsWith('event:') ? text.split('\n').find((l) => l.startsWith('data:'))!.slice(5) : text;
	return { status: res.status, body: JSON.parse(data) };
}

describe('a Buildee app self-hosted behind the open-source gateway', () => {
	it('lets an MCP client complete OAuth discovery and call a tool, with spoofed headers stripped', async () => {
		// 1. Unauthenticated: 401 pointing at the protected-resource metadata
		const first = await fetch(`${APP_URL}/mcp`, { method: 'POST', body: '{}' });
		expect(first.status).toBe(401);
		const metaUrl = /resource_metadata="([^"]+)"/.exec(first.headers.get('www-authenticate') ?? '')![1];

		// 2. Metadata names the provider; the provider's discovery names its token endpoint
		const meta = (await (await fetch(metaUrl)).json()) as { resource: string; authorization_servers: string[] };
		expect(meta.resource).toBe(APP_URL);
		const discovery = (await (await fetch(`${meta.authorization_servers[0]}/.well-known/openid-configuration`)).json()) as { token_endpoint: string };

		// 3. Token for this resource (the mock stands in for the authorization-code exchange)
		const tokenRes = await fetch(discovery.token_endpoint, {
			method: 'POST',
			body: new URLSearchParams({ grant_type: 'authorization_code', resource: meta.resource, scope: 'openid mcp:tools' }),
		});
		const { access_token } = (await tokenRes.json()) as { access_token: string };

		// 4. tools/list and tools/call through the gateway
		const list = await rpc(access_token, { jsonrpc: '2.0', id: 1, method: 'tools/list' });
		expect(list.status).toBe(200);
		expect(list.body.result.tools.map((t: { name: string }) => t.name)).toEqual(['whoami']);

		const called = await rpc(
			access_token,
			{ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'whoami', arguments: {} } },
			{ 'X-Builduo-User-Id': 'someone-else', 'X-Builduo-User-Email': 'evil@example.test' },
		);
		expect(called.status).toBe(200);
		expect(JSON.parse(called.body.result.content[0].text)).toEqual({ id: 'user-123', email: 'ada@example.test', tenant: 'acme' });

		// Nothing but the provider and the app itself was contacted
		expect(new Set(outbound)).toEqual(new Set([idp.issuer, APP_URL]));
	});

	it('refuses the app directly without the gateway, and a token minted for another resource', async () => {
		const direct = await app.fetch(new Request(`${APP_URL}/mcp`, { method: 'POST', body: '{}' }), { BUILDUO_GATEWAY_SECRET: SECRET }, execCtx);
		expect(direct.status).toBe(401);

		const other = await idp.token({ aud: 'https://another-app.test', scope: 'mcp:tools' });
		expect((await rpc(other, { jsonrpc: '2.0', id: 1, method: 'tools/list' })).status).toBe(401);
	});
});

describe('self-hosted API routes (D39)', () => {
	it("guard the app's routes with the provider's tokens, per-origin CORS and the app's own route table", async () => {
		const token = await idp.token({ aud: APP_URL, scope: 'openid mcp:tools', sub: 'kim', email: 'kim@acme.test' });
		const origin = 'https://frontend.self-hosted.test';

		const preflight = await viaGateway(`${APP_URL}/api/whoami`, { method: 'OPTIONS', headers: { Origin: origin } });
		expect(preflight.status).toBe(204);
		expect(preflight.headers.get('access-control-allow-origin')).toBe(origin);

		const anonymous = await viaGateway(`${APP_URL}/api/whoami`, { headers: { Origin: origin } });
		expect(anonymous.status).toBe(401);

		const res = await viaGateway(`${APP_URL}/api/whoami`, { headers: { Authorization: `Bearer ${token}`, Origin: origin, 'X-Builduo-User-Id': 'spoofed' } });
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({ id: 'kim', email: 'kim@acme.test', tenant: 'acme' });
		expect(res.headers.get('access-control-allow-origin')).toBe(origin);

		const elsewhere = await viaGateway(`${APP_URL}/api/whoami`, { headers: { Authorization: `Bearer ${token}`, Origin: 'https://evil.test' } });
		expect(elsewhere.headers.get('access-control-allow-origin')).toBeNull();
	});

	it("can't be reached around the gateway, and the document is public", async () => {
		const direct = await app.fetch(new Request(`${APP_URL}/api/whoami`), { BUILDUO_GATEWAY_SECRET: SECRET }, execCtx);
		expect(direct.status).toBe(401);
		const doc = (await (await viaGateway(`${APP_URL}/openapi.json`)).json()) as any;
		expect(doc.paths['/api/whoami'].get.operationId).toBe('whoami');
	});
});
