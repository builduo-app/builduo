/**
 * The single layout end to end (seams 1 and 2 joined): the entry file `buildee self-host`
 * generates, with the vars it writes, run as the one worker in front of the app. An MCP client
 * signs a person in and calls a tool; the issuer, the gateway (keys through its jwks option) and
 * the app all answer at the app's own URL, and the worker never fetches its own JWKS.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { clearJwksCache } from '@buildee/gateway';
import { clearDiscoveryCache, clearRouteCache } from '@buildee/gateway/worker';
// @ts-expect-error the CLI is plain JavaScript
import { generatedWorker } from '../../cli/src/self-host.mjs';
import { Browser, codeFrom, freshDb, keyJson, pkce } from './harness.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const ENTRY = path.join(here, 'single-layout', 'worker.ts');
const APP_URL = 'https://invoices.acct.workers.dev';
const REDIRECT = 'http://127.0.0.1:33418/callback';

type Worker = { fetch(req: Request, env: Record<string, unknown>, ctx: ExecutionContext): Promise<Response> };
let worker: Worker;
let env: Record<string, unknown>;
let dispose: () => Promise<void>;
const mail: { to: string; text: string }[] = [];
const outbound: string[] = [];
const ctx = { waitUntil: () => {}, passThroughOnException: () => {}, props: {} } as unknown as ExecutionContext;

beforeAll(async () => {
	fs.writeFileSync(ENTRY, generatedWorker('./index', 'issuer'));
	worker = (await import(ENTRY)).default as Worker;
	let db: D1Database;
	({ db, dispose } = await freshDb());
	// The vars `buildee self-host --layout single --auth issuer` writes, plus its secrets and bindings
	env = {
		OIDC_ISSUER: APP_URL,
		PUBLIC_URL: APP_URL,
		OIDC_REQUIRED_SCOPE: 'mcp:tools',
		ISSUER_URL: APP_URL,
		RESOURCES: APP_URL,
		ALLOWED_EMAIL_DOMAINS: 'acme.com',
		MAIL_FROM: 'sign-in@acme.com',
		APP_NAME: 'Acme invoices',
		BUILDUO_GATEWAY_SECRET: 's'.repeat(43),
		ISSUER_SIGNING_KEY: await keyJson(),
		ISSUER_DB: db,
		MAIL: { send: async (m: { to: string; text: string }) => void mail.push(m) },
	};
	clearJwksCache();
	clearDiscoveryCache();
	vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
		const req = input instanceof Request ? input : new Request(String(input), init);
		outbound.push(req.url);
		if (req.url.startsWith(APP_URL)) return worker.fetch(req, env, ctx);
		throw new Error(`unexpected fetch ${req.url}`);
	});
});
afterAll(async () => {
	vi.restoreAllMocks();
	clearRouteCache();
	fs.rmSync(ENTRY, { force: true });
	await dispose();
});

const form = (url: string, body: Record<string, string>) =>
	fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(body) });

async function rpc(token: string, body: unknown) {
	const res = await fetch(`${APP_URL}/mcp`, {
		method: 'POST',
		headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
		body: JSON.stringify(body),
	});
	const text = await res.text();
	return { status: res.status, body: JSON.parse(text.startsWith('event:') ? text.split('\n').find((l) => l.startsWith('data:'))!.slice(5) : text) };
}

describe('the generated single-layout worker', () => {
	it('serves sign-in, the gateway and the app at one URL', async () => {
		const first = await fetch(`${APP_URL}/mcp`, { method: 'POST', body: '{}' });
		expect(first.status).toBe(401);
		const prm = (await (await fetch(/resource_metadata="([^"]+)"/.exec(first.headers.get('www-authenticate')!)![1])).json()) as { authorization_servers: string[]; resource: string };
		expect(prm.authorization_servers).toEqual([APP_URL]);
		const as = (await (await fetch(`${APP_URL}/.well-known/oauth-authorization-server`)).json()) as Record<string, string>;
		expect(as.issuer).toBe(APP_URL);

		const { client_id } = (await (await fetch(as.registration_endpoint, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ client_name: 'Claude', redirect_uris: [REDIRECT] }) })).json()) as { client_id: string };
		const { verifier, challenge } = await pkce();
		const browser = new Browser((r) => worker.fetch(new Request(r.url.replace('https://auth.acme.test', APP_URL), r), env, ctx));
		const authorize = `${as.authorization_endpoint}?${new URLSearchParams({ response_type: 'code', client_id, redirect_uri: REDIRECT, code_challenge: challenge, code_challenge_method: 'S256', scope: 'openid email mcp:tools', resource: prm.resource })}`;
		const toSignIn = await browser.get(authorize);
		const page = await (await browser.get(toSignIn.headers.get('location')!)).text();
		expect(page).toContain('Sign in to Acme invoices');
		await browser.post('/sign-in', { email: 'kim@acme.com', csrf: /name="csrf" value="([^"]+)"/.exec(page)![1], request: /name="request" value="([^"]+)"/.exec(page)![1] });
		expect(mail.map((m) => m.to)).toEqual(['kim@acme.com']);
		const link = /(https:\/\/\S+\/sign-in\/verify\?token=\S+)/.exec(mail[0].text)![1];
		const consent = await browser.get((await browser.get(link)).headers.get('location')!);
		const html = await consent.text();
		const back = await browser.post('/oauth/authorize', { csrf: /name="csrf" value="([^"]+)"/.exec(html)![1], request: /name="request" value="([^"]+)"/.exec(html)![1], decision: 'allow' });
		const { code } = codeFrom(back);

		const tokens = (await (await form(as.token_endpoint, { grant_type: 'authorization_code', code, code_verifier: verifier, client_id, redirect_uri: REDIRECT })).json()) as { access_token: string };
		outbound.length = 0;
		const called = await rpc(tokens.access_token, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'whoami', arguments: {} } });
		expect(called.status).toBe(200);
		const who = JSON.parse(called.body.result.content[0].text);
		expect(who).toMatchObject({ email: 'kim@acme.com' });
		expect(who.id).toMatch(/^usr_[a-z2-7]{26}$/);
		// The tool call needed no JWKS or discovery fetch: the gateway had the keys from the env
		expect(outbound).toEqual([`${APP_URL}/mcp`]);
	});
});
