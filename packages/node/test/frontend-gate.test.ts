import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { pushSchema } from 'drizzle-kit/api';
import type { PgDatabase } from 'drizzle-orm/pg-core';
import { createGateway, type GatewayApp } from '../../gateway/src/core.js';
import { routesFromOpenApi } from '../../gateway/src/api.js';
import { clearJwksCache } from '../../gateway/src/jwks.js';
import { mockProvider, type MockProvider } from '../../gateway/test/mock-oidc.js';
import invoiceApp from '../../create-builduo-app/templates/invoice-tracker/src/index.js';
import * as invoiceSchema from '../../create-builduo-app/templates/invoice-tracker/src/db/schema.js';
// The example frontend's own modules: the gate runs the code a developer ships
import { createClient } from '../../../examples/invoice-frontend/client.js';
import { createAuth } from '../../../examples/invoice-frontend/auth.js';
import { createNodeApp, type NodeApp } from '../src/index.js';

/**
 * Release gate for Phase 6.6 (D39): a frontend built from the app's /openapi.json signs in with
 * PKCE, lists invoices, adds one, and the same person sees it through MCP (as in Claude).
 *
 * The app is the invoice template on @builduo/node; in front of it the gateway core configured as
 * Builduo's dispatch worker is (Builduo issuer, `oauth` tokens with the app as audience and the
 * project as tenant, API tokens, the admin channel). Builduo's OAuth server is stood in for by a
 * small PKCE authorization server here; its own behaviour (consent, resource binding, rotation,
 * revocation, CORS) is covered by builduo/tests/functional/frontend_clients.spec.ts.
 */
const APP_URL = 'https://invoices-k3f9.builduo.test';
const ISSUER = 'https://builduo.test';
const SECRET = 'q'.repeat(64);
const PROJECT = 'project-invoices';
const FRONTEND = 'frontend-client-1';
const REDIRECT = 'http://localhost:5173/';
const ANA = 'ps_ana_in_invoices';

let app: NodeApp;
let idp: MockProvider;
let apiKeys: MockProvider;
let gateway: ReturnType<typeof createGateway<GatewayApp>>;
const grants = new Map<string, { challenge: string; redirect: string; resource: string }>();
const refreshTokens = new Map<string, boolean>();

const accessToken = (resource: string) =>
	idp.token({ aud: resource, sub: ANA, scope: 'mcp:tools', token_use: 'oauth', tenant: PROJECT, project_id: PROJECT, client_id: FRONTEND });

/** Builduo's OAuth endpoints, as far as a frontend uses them (PKCE S256, exact redirect, rotation). */
async function authorizationServer(req: Request): Promise<Response | null> {
	const url = new URL(req.url);
	if (url.origin !== ISSUER) return null;
	if (url.pathname === '/oauth/authorize') {
		const p = url.searchParams;
		if (p.get('client_id') !== FRONTEND || p.get('redirect_uri') !== REDIRECT) return new Response('bad client', { status: 400 });
		if (p.get('code_challenge_method') !== 'S256' || !p.get('code_challenge')) return new Response('PKCE required', { status: 400 });
		// The person signs in and approves the consent screen
		const code = crypto.randomUUID();
		grants.set(code, { challenge: p.get('code_challenge')!, redirect: p.get('redirect_uri')!, resource: p.get('resource')! });
		return Response.redirect(`${REDIRECT}?code=${code}&state=${p.get('state')}`, 302);
	}
	if (url.pathname === '/oauth/token' && req.method === 'POST') {
		const f = new URLSearchParams(await req.text());
		const issue = async (resource: string) => {
			const refresh = crypto.randomUUID();
			refreshTokens.set(refresh, true);
			return Response.json({ access_token: await accessToken(resource), refresh_token: refresh, token_type: 'Bearer', expires_in: 3600 });
		};
		if (f.get('client_id') !== FRONTEND) return Response.json({ error: 'invalid_client' }, { status: 401 });
		if (f.get('grant_type') === 'authorization_code') {
			const grant = grants.get(f.get('code') ?? '');
			grants.delete(f.get('code') ?? '');
			const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(f.get('code_verifier') ?? ''));
			const challenge = btoa(String.fromCharCode(...new Uint8Array(digest))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
			if (!grant || grant.challenge !== challenge || grant.redirect !== f.get('redirect_uri')) {
				return Response.json({ error: 'invalid_grant' }, { status: 400 });
			}
			return issue(grant.resource);
		}
		if (f.get('grant_type') === 'refresh_token') {
			const old = f.get('refresh_token') ?? '';
			if (!refreshTokens.get(old)) return Response.json({ error: 'invalid_grant' }, { status: 400 });
			refreshTokens.set(old, false); // rotation: the old one is spent
			return issue(f.get('resource') ?? APP_URL);
		}
		return Response.json({ error: 'unsupported_grant_type' }, { status: 400 });
	}
	if (url.pathname === '/oauth/revoke' && req.method === 'POST') {
		refreshTokens.set(new URLSearchParams(await req.text()).get('token') ?? '', false);
		return new Response(null, { status: 200 });
	}
	return (await idp.handle(req)) ?? (await apiKeys.handle(req));
}

/** The network: Builduo, else the app's host through the gateway. */
async function net(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
	const req = input instanceof Request ? input : new Request(String(input), init);
	const fromBuilduo = await authorizationServer(req);
	if (fromBuilduo) return fromBuilduo;
	if (req.url.startsWith(APP_URL)) return gateway.fetch(req);
	throw new Error(`unexpected fetch ${req.url}`);
}

function memoryStorage() {
	const values = new Map<string, string>();
	return {
		getItem: (k: string) => values.get(k) ?? null,
		setItem: (k: string, v: string) => void values.set(k, v),
		removeItem: (k: string) => void values.delete(k),
	} as unknown as Storage;
}

beforeAll(async () => {
	idp = await mockProvider(ISSUER, {}, { jwksPath: '/.well-known/jwks.json' });
	apiKeys = await mockProvider(ISSUER, {}, { jwksPath: '/.well-known/api-token-jwks.json', rsaKid: 'api-token-key-1' });
	clearJwksCache();
	vi.spyOn(globalThis, 'fetch').mockImplementation(net as typeof fetch);

	app = await createNodeApp(invoiceApp, {
		database: 'pglite:memory',
		// As Builduo deploys it: the app's URL and the OAuth server, for the document
		env: { BUILDUO_GATEWAY_SECRET: SECRET, JWKS_AUDIENCE: APP_URL, JWKS_ISSUER: ISSUER },
	});
	await (await pushSchema(invoiceSchema, app.database!.db as unknown as PgDatabase<any>)).apply();

	// What Builduo publishes after a deploy: the route table from the deployed document
	const doc = await (await app.fetch(new Request(`${APP_URL}/openapi.json`))).json();
	const hosted: GatewayApp = {
		appUrl: APP_URL,
		mcpPath: '/mcp',
		secrets: [SECRET],
		tenant: PROJECT,
		forward: (req) => app.fetch(req),
		api: { path: '/api', origins: ['http://localhost:*'], routes: routesFromOpenApi(doc) },
	};
	gateway = createGateway({
		issuer: ISSUER,
		jwksUrl: idp.jwksUrl,
		scope: 'mcp:tools',
		tokenUse: 'oauth',
		tenantClaim: 'tenant',
		audienceArray: false,
		resolveApp: async () => hosted,
		apiTokens: { jwksUrl: apiKeys.jwksUrl, allowed: (_app, id) => id === 'tok-1' },
		admin: {},
	});
});

afterAll(async () => {
	vi.restoreAllMocks();
	await app?.close();
});

describe('release gate: a frontend from /openapi.json, the same person as in Claude', () => {
	it('signs in with PKCE, lists and adds invoices, and the tool sees the same ones', async () => {
		const api = await createClient(`${APP_URL}/openapi.json`, { token: () => auth.token() });
		expect(api.appUrl).toBe(APP_URL);
		expect(Object.keys(api.operations).sort()).toEqual(['addInvoice', 'listInvoices', 'markPaid']);

		const oauth = api.oauth!;
		const auth = createAuth({
			authorizationUrl: oauth.authorizationUrl,
			tokenUrl: oauth.tokenUrl,
			clientId: FRONTEND,
			redirectUri: REDIRECT,
			resource: api.appUrl,
			storage: memoryStorage(),
		});
		expect(oauth.authorizationUrl).toBe(`${ISSUER}/oauth/authorize`);

		// Signed out: the API refuses, in the envelope the document describes
		await expect(api.operations.listInvoices()).rejects.toMatchObject({ status: 401, code: 'UNAUTHORIZED' });

		// The browser goes to Builduo and comes back to the redirect URL with a code
		const consent = await fetch(await auth.start(), { redirect: 'manual' });
		await auth.finish(consent.headers.get('location')!);
		expect(auth.signedIn).toBe(true);

		expect((await api.operations.listInvoices()).invoices).toEqual([]);
		const { invoice } = await api.operations.addInvoice({ client: 'Globex', amount: 75, dueDate: '2030-06-30' });
		expect(invoice).toMatchObject({ client: 'Globex', amount: 75, currency: 'USD', paid: false });
		expect((await api.operations.listInvoices({ unpaidOnly: true })).invoices.map((i: any) => i.id)).toEqual([invoice.id]);

		// In Claude: the same person, over MCP through the same gateway
		const rpc = await fetch(`${APP_URL}/mcp`, {
			method: 'POST',
			headers: {
				Authorization: `Bearer ${await accessToken(APP_URL)}`,
				'Content-Type': 'application/json',
				Accept: 'application/json, text/event-stream',
			},
			body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'list_invoices', arguments: {} } }),
		});
		const text = await rpc.text();
		const reply = JSON.parse(text.startsWith('event:') ? text.split('\n').find((l) => l.startsWith('data:'))!.slice(5) : text);
		expect(JSON.parse(reply.result.content[0].text).invoices.map((i: any) => i.id)).toEqual([invoice.id]);

		// Marking it paid from the page shows in the tool's view too
		await api.operations.markPaid({ id: invoice.id });
		expect((await api.operations.listInvoices({ unpaidOnly: true })).invoices).toEqual([]);

		// Validation errors arrive in the envelope
		await expect(api.operations.addInvoice({ client: '' })).rejects.toMatchObject({ status: 400, code: 'VALIDATION_ERROR' });

		// Refresh rotates; sign-out revokes, so the old refresh token is dead
		await auth.refresh();
		await auth.signOut();
		expect(auth.signedIn).toBe(false);
		await expect(api.operations.listInvoices()).rejects.toMatchObject({ status: 401 });
	});

	it("lets the developer's server call with an API token, and keeps people out of the admin channel", async () => {
		const token = await apiKeys.token({ aud: APP_URL, token_use: 'api', tenant: PROJECT, sub: ANA, jti: 'tok-1', exp: undefined });
		const res = await fetch(`${APP_URL}/api/invoices`, { headers: { Authorization: `Bearer ${token}` } });
		expect(res.status).toBe(200);
		expect(((await res.json()) as any).invoices).toHaveLength(1);

		const asPerson = await fetch(`${APP_URL}/api/external/tools`, { headers: { Authorization: `Bearer ${await accessToken(APP_URL)}` } });
		expect(asPerson.status).toBe(401);
		const withApiToken = await fetch(`${APP_URL}/api/external/tools`, { headers: { Authorization: `Bearer ${token}` } });
		expect(withApiToken.status).toBe(401);
	});

	it("lets a local frontend's browser call the API (CORS for the dev origin, never *)", async () => {
		const preflight = await fetch(`${APP_URL}/api/invoices`, { method: 'OPTIONS', headers: { Origin: 'http://localhost:5173' } });
		expect(preflight.status).toBe(204);
		expect(preflight.headers.get('access-control-allow-origin')).toBe('http://localhost:5173');
		const other = await fetch(`${APP_URL}/api/invoices`, { method: 'OPTIONS', headers: { Origin: 'https://elsewhere.test' } });
		expect(other.headers.get('access-control-allow-origin')).toBeNull();
	});
});
