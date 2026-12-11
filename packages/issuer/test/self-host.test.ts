/**
 * Self-host smoke test (spec "Testing Decisions", seam 1): a Builduo app behind the open-source
 * gateway, with @builduo/issuer as the OpenID provider instead of a mock. An MCP client discovers
 * everything from the app's 401, registers, signs a person in by email link, calls a tool as that
 * person, refreshes, revokes, and is refused afterwards. Nothing else is contacted.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { AppBuilder, defineTools, tool } from '@builduo/framework';
import gatewayWorker, { clearDiscoveryCache, clearRouteCache, type GatewayEnv } from '@builduo/gateway/worker';
import { clearJwksCache } from '@builduo/gateway';
import {
	allow,
	APP_URL,
	authorizeUrl,
	Browser,
	codeFrom,
	exchange,
	freshDb,
	ISSUER_URL,
	pkce,
	REDIRECT as HARNESS_REDIRECT,
	registerClient,
	signIn,
	testIssuer,
	type TestIssuer,
} from './harness.js';

const SECRET = 'h'.repeat(64);
const REDIRECT = 'http://127.0.0.1:33418/callback';

const app = new AppBuilder().build({
	modules: [
		defineTools([
			tool({
				name: 'whoami',
				description: 'Who the gateway says is calling',
				input: z.object({}),
				handler: async (_input, ctx) => ({ id: ctx.user!.id, email: ctx.user!.email }),
			}),
		]),
	],
	features: { mcp: true },
}).app;

const execCtx = { waitUntil: () => {}, passThroughOnException: () => {}, props: {} } as unknown as ExecutionContext;

let dispose: () => Promise<void>;
let t: TestIssuer;
const outbound: string[] = [];

const gatewayEnv = (): GatewayEnv => ({
	OIDC_ISSUER: ISSUER_URL,
	PUBLIC_URL: APP_URL,
	OIDC_REQUIRED_SCOPE: 'mcp:tools',
	BUILDUO_GATEWAY_SECRET: SECRET,
	APP: { fetch: (req) => Promise.resolve(app.fetch(req, { BUILDUO_GATEWAY_SECRET: SECRET }, execCtx)) },
});

beforeAll(async () => {
	let db: D1Database;
	({ db, dispose } = await freshDb());
	t = await testIssuer(db);
	clearJwksCache();
	clearDiscoveryCache();
	vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
		const req = input instanceof Request ? input : new Request(String(input), init);
		outbound.push(new URL(req.url).origin);
		if (req.url.startsWith(ISSUER_URL)) return t.issuer.fetch(req);
		if (req.url.startsWith(APP_URL)) return gatewayWorker.fetch(req, gatewayEnv());
		throw new Error(`unexpected fetch ${req.url}`);
	});
});
afterAll(async () => {
	vi.restoreAllMocks();
	await dispose();
});
afterEach(() => clearRouteCache());

async function rpc(token: string, body: unknown) {
	const res = await fetch(`${APP_URL}/mcp`, {
		method: 'POST',
		headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
		body: JSON.stringify(body),
	});
	const text = await res.text();
	const data = text.startsWith('event:') ? text.split('\n').find((l) => l.startsWith('data:'))!.slice(5) : text;
	return { status: res.status, body: JSON.parse(data) };
}

const form = (url: string, body: Record<string, string>) =>
	fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(body) });

describe('a Builduo app self-hosted with @builduo/issuer', () => {
	it('takes an MCP client from a 401 to a tool call as the signed-in person, then through refresh and revoke', async () => {
		// 1. Discovery from the app's 401
		const first = await fetch(`${APP_URL}/mcp`, { method: 'POST', body: '{}' });
		expect(first.status).toBe(401);
		const metaUrl = /resource_metadata="([^"]+)"/.exec(first.headers.get('www-authenticate') ?? '')![1];
		const prm = (await (await fetch(metaUrl)).json()) as { resource: string; authorization_servers: string[]; scopes_supported: string[] };
		expect(prm.authorization_servers).toEqual([ISSUER_URL]);
		const as = (await (await fetch(`${prm.authorization_servers[0]}/.well-known/oauth-authorization-server`)).json()) as Record<string, string>;

		// 2. Dynamic client registration, as Claude.ai does
		const reg = await fetch(as.registration_endpoint, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ client_name: 'Claude', redirect_uris: [REDIRECT] }) });
		const { client_id } = (await reg.json()) as { client_id: string };

		// 3. The person signs in by email link and allows access, in their browser
		const { verifier, challenge } = await pkce();
		const authorize = `${as.authorization_endpoint}?${new URLSearchParams({ response_type: 'code', client_id, redirect_uri: REDIRECT, code_challenge: challenge, code_challenge_method: 'S256', scope: prm.scopes_supported.join(' '), resource: prm.resource, state: 'xyz' })}`;
		const browser = new Browser((r) => t.issuer.fetch(r));
		const toSignIn = await browser.get(authorize);
		const signInForm = await (await browser.get(toSignIn.headers.get('location')!)).text();
		await browser.post('/sign-in', {
			email: 'ada@acme.test',
			csrf: /name="csrf" value="([^"]+)"/.exec(signInForm)![1],
			request: /name="request" value="([^"]+)"/.exec(signInForm)![1],
		});
		const verified = await browser.get(t.mail.at(-1)!.link);
		const consent = await browser.get(verified.headers.get('location')!);
		const { code, state, iss } = codeFrom(await allow(browser, consent));
		expect({ state, iss }).toEqual({ state: 'xyz', iss: ISSUER_URL });

		// 4. Tokens, then tools/list and tools/call through the gateway
		const tokens = (await (await form(as.token_endpoint, { grant_type: 'authorization_code', code, code_verifier: verifier, client_id, redirect_uri: REDIRECT, resource: prm.resource })).json()) as Record<string, string>;
		const list = await rpc(tokens.access_token, { jsonrpc: '2.0', id: 1, method: 'tools/list' });
		expect(list.body.result.tools.map((x: { name: string }) => x.name)).toEqual(['whoami']);
		const called = await rpc(tokens.access_token, { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'whoami', arguments: {} } });
		const who = JSON.parse(called.body.result.content[0].text);
		expect(who.email).toBe('ada@acme.test');
		expect(who.id).toMatch(/^usr_[a-z2-7]{26}$/);

		// 5. Refresh gives a working token for the same person
		const refreshed = (await (await form(as.token_endpoint, { grant_type: 'refresh_token', refresh_token: tokens.refresh_token, client_id })).json()) as Record<string, string>;
		const again = await rpc(refreshed.access_token, { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'whoami', arguments: {} } });
		expect(JSON.parse(again.body.result.content[0].text).id).toBe(who.id);

		// 6. Revoke; the refresh token is refused afterwards
		expect((await form(as.revocation_endpoint, { token: refreshed.refresh_token, client_id })).status).toBe(200);
		const refused = await form(as.token_endpoint, { grant_type: 'refresh_token', refresh_token: refreshed.refresh_token, client_id });
		expect(((await refused.json()) as { error: string }).error).toBe('invalid_grant');

		expect(new Set(outbound)).toEqual(new Set([ISSUER_URL, APP_URL]));
	});

	it('refuses a token the same issuer minted for another app', async () => {
		// The same issuer (same key and URL), now serving a second app
		const two = await testIssuer(t.options.db, { resources: [APP_URL, 'https://crm.acme.test'], signingKey: t.options.signingKey });
		const { body: client } = await registerClient(two);
		const { verifier, challenge } = await pkce();
		const browser = new Browser((r) => two.issuer.fetch(r));
		const consent = await signIn(two, browser, authorizeUrl({ client_id: client.client_id, code_challenge: challenge, resource: 'https://crm.acme.test' }));
		const { code } = codeFrom(await allow(browser, consent));
		const crm = await exchange(two, { grant_type: 'authorization_code', code, code_verifier: verifier, client_id: client.client_id, redirect_uri: HARNESS_REDIRECT });
		expect(crm.status).toBe(200);
		expect((await rpc(crm.body.access_token, { jsonrpc: '2.0', id: 1, method: 'tools/list' })).status).toBe(401);
	});
});
