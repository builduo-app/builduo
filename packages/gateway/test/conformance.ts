/**
 * The gateway's behaviour at its boundary, as one suite run against every deployment of it:
 * the standalone worker (gateway.test.ts) and Builduo's dispatch worker. A deployment supplies a
 * target (how to call it, mint tokens and watch the app behind it) and its test runner's functions,
 * so the suite runs under different vitest versions and pools. It imports nothing from vitest.
 */
import { gatewaySignedString, hmacSha256Hex } from '../src/contract.js';
import { KEYS_STALE_GRACE_MS, KEYS_TTL_MS, REFETCH_MIN_MS } from '../src/jwks.js';

export interface ConformanceTarget {
	/** The app's public URL, the provider's issuer and the scope tokens must carry. */
	appUrl: string;
	issuer: string;
	scope: string;
	/** The secret the app verifies signatures with (the newest one). */
	secret: string;
	/** The signed header values a default token produces. */
	identity: { userId: string; email: string; name: string; scopes: string; tenant: string; clientId: string };
	/** Fresh state: caches cleared, the JWKS reachable, nothing forwarded, the default app answer. */
	reset(): void;
	call(path: string, init?: RequestInit): Promise<Response>;
	forwarded(): Request[];
	setAppResponse(answer: (req: Request) => Response | Promise<Response>): void;
	/** A valid token for this app; `claims` override, `foreignKey` signs with a key the provider never published. */
	token(claims?: Record<string, unknown>, opts?: { foreignKey?: boolean }): Promise<string>;
	setJwksAvailable(available: boolean): void;
	jwksFetches(): number;
	/**
	 * Configure the scopes each tool needs (D7), as the deployment would: env for the standalone
	 * worker, the per-app config for Builduo. Called after reset(); reset() clears it.
	 */
	setToolScopes(map: Record<string, string[]>): void | Promise<void>;
	/**
	 * Take a scope away from the default token's user after the token was issued, and let the
	 * deployment's config refresh. Deployments that can only revoke at token expiry omit it.
	 */
	revokeScope?(scope: string): Promise<void>;
	/** Deployment-specific tokens that must be refused (e.g. another tenant). */
	extraBadTokens?: [string, () => Promise<string>][];
}

/** The parts of a vitest-compatible runner the suite uses. */
export interface Runner {
	describe(name: string, fn: () => void): void;
	it(name: string, fn: () => Promise<void> | void): void;
	expect: any;
	beforeEach(fn: () => void): void;
	afterEach(fn: () => void): void;
	vi: { useFakeTimers(opts?: unknown): unknown; useRealTimers(): unknown; setSystemTime(t: number | Date): unknown };
}

const list = { jsonrpc: '2.0', id: 1, method: 'tools/list' };

function mcpPost(bearer: string | null, body: unknown, extra: Record<string, string> = {}): RequestInit {
	return {
		method: 'POST',
		headers: {
			'Content-Type': 'application/json',
			Accept: 'application/json, text/event-stream',
			...(bearer ? { Authorization: `Bearer ${bearer}` } : {}),
			...extra,
		},
		body: JSON.stringify(body),
	};
}

export function gatewayConformance(target: ConformanceTarget, { describe, it, expect, beforeEach, afterEach, vi }: Runner) {
	const prm = `${target.appUrl}/.well-known/oauth-protected-resource`;

	beforeEach(() => target.reset());
	afterEach(() => {
		vi.useRealTimers();
	});

	describe('gateway contract: routing', () => {
		it('serves the protected-resource metadata itself, naming the provider and the app URL', async () => {
			for (const path of ['/.well-known/oauth-protected-resource', '/.well-known/oauth-protected-resource/mcp']) {
				const res = await target.call(path);
				expect(res.status).toBe(200);
				const body = (await res.json()) as Record<string, unknown>;
				expect(body.resource).toBe(target.appUrl);
				expect(body.authorization_servers).toEqual([target.issuer]);
				expect(body.scopes_supported).toEqual([target.scope]);
			}
			expect(target.forwarded()).toHaveLength(0);
		});

		it('passes other paths through with the app auth intact but without client X-Builduo-* headers', async () => {
			target.setAppResponse(() => new Response('ok'));
			// Not /api: since D39 that path is protected like /mcp (api.test.ts)
			const res = await target.call('/pages/things', {
				headers: { Authorization: 'Bearer app-own-token', 'X-Builduo-User-Id': 'spoofed', Cookie: 'a=b' },
			});
			expect(res.status).toBe(200);
			const fwd = target.forwarded()[0];
			expect(fwd.headers.get('authorization')).toBe('Bearer app-own-token');
			expect(fwd.headers.get('x-builduo-user-id')).toBeNull();
		});

		it('never forwards platform-internal /__ paths, however they are spelled', async () => {
			target.setAppResponse(() => new Response('ran'));
			for (const path of ['/__jobs', '//__jobs', '/%5F%5Fjobs', '/%5f%5fJOBS', '/__anything/else']) {
				const res = await target.call(path, { method: 'POST', body: JSON.stringify({ handler: 'x', payload: {} }) });
				expect(res.status, path).toBe(404);
			}
			expect(target.forwarded()).toHaveLength(0);
		});
	});

	describe('gateway contract: MCP path authentication', () => {
		it('forwards a valid token with signed identity headers and nothing the client sent', async () => {
			const res = await target.call(
				'/mcp',
				mcpPost(await target.token(), list, {
					'X-Builduo-User-Id': 'ps_attacker',
					'x-builduo-tenant': 'other-tenant',
					'X-Builduo-Gateway-Signature': 't=1,v1=forged',
					Cookie: 'session=abc',
				}),
			);
			expect(res.status).toBe(200);
			expect(target.forwarded()).toHaveLength(1);
			const fwd = target.forwarded()[0];
			const id = target.identity;
			expect(fwd.headers.get('authorization')).toBeNull();
			expect(fwd.headers.get('cookie')).toBeNull();
			expect(fwd.headers.get('x-builduo-user-id')).toBe(id.userId);
			expect(fwd.headers.get('x-builduo-user-email')).toBe(id.email);
			expect(fwd.headers.get('x-builduo-user-name')).toBe(id.name);
			expect(fwd.headers.get('x-builduo-scopes')).toBe(id.scopes);
			expect(fwd.headers.get('x-builduo-tenant')).toBe(id.tenant);
			expect(fwd.headers.get('x-builduo-client-id')).toBe(id.clientId);
			expect(await fwd.text()).toContain('tools/list');

			// The signature verifies with the app's secret over the contract's string
			const [, t, mac] = fwd.headers.get('x-builduo-gateway-signature')!.match(/^t=(\d+),v1=([0-9a-f]{64})$/)!;
			expect(Math.abs(Number(t) - Date.now() / 1000)).toBeLessThan(5);
			expect(mac).toBe(await hmacSha256Hex(target.secret, gatewaySignedString(Number(t), 'POST', '/mcp', id)));
		});

		it('answers 401 with the metadata pointer when there is no token', async () => {
			const res = await target.call('/mcp', mcpPost(null, { jsonrpc: '2.0', id: 1, method: 'initialize' }));
			expect(res.status).toBe(401);
			expect(res.headers.get('www-authenticate')).toBe(`Bearer resource_metadata="${prm}"`);
			expect(target.forwarded()).toHaveLength(0);
		});

		const now = () => Math.floor(Date.now() / 1000);
		const badTokens: [string, () => Promise<string>][] = [
			['wrong audience (a token for another app)', () => target.token({ aud: 'https://another-app.example' })],
			['expired', () => target.token({ exp: now() - 120 })],
			['a not-before in the future', () => target.token({ nbf: now() + 600 })],
			['wrong issuer', () => target.token({ iss: 'https://evil.example' })],
			['missing scope', () => target.token({ scope: 'other', scp: undefined })],
			['signed with an unknown key', () => target.token({}, { foreignKey: true })],
			['garbage', async () => 'not.a.jwt'],
			...(target.extraBadTokens ?? []),
		];
		for (const [label, make] of badTokens) {
			it(`rejects a token with ${label} (401, invalid_token)`, async () => {
				const res = await target.call('/mcp', mcpPost(await make(), list));
				expect(res.status).toBe(401);
				expect(res.headers.get('www-authenticate')).toContain('error="invalid_token"');
				expect(res.headers.get('www-authenticate')).toContain(`resource_metadata="${prm}"`);
				expect(target.forwarded()).toHaveLength(0);
			});
		}

		it('fails closed (503) when the JWKS cannot be fetched', async () => {
			target.setJwksAvailable(false);
			const res = await target.call('/mcp', mcpPost(await target.token(), list));
			expect(res.status).toBe(503);
			expect(target.forwarded()).toHaveLength(0);
		});
	});

	describe('gateway contract: JWKS outages (fail closed after a bounded grace period)', () => {
		const start = new Date('2026-11-21T10:00:00Z').getTime();
		async function at(ms: number) {
			vi.setSystemTime(start + ms);
			return target.call('/mcp', mcpPost(await target.token(), list));
		}

		it('keeps serving cached keys during an outage within the grace period, without refetching on every request', async () => {
			vi.useFakeTimers({ toFake: ['Date'] });
			expect((await at(0)).status).toBe(200);
			const first = target.jwksFetches();
			target.setJwksAvailable(false);
			expect((await at(KEYS_TTL_MS + 1000)).status).toBe(200); // stale, refresh failed
			expect(target.jwksFetches()).toBe(first + 1);
			expect((await at(KEYS_TTL_MS + 2000)).status).toBe(200); // backing off: no new attempt
			expect((await at(KEYS_TTL_MS + 3000)).status).toBe(200);
			expect(target.jwksFetches()).toBe(first + 1);
			expect((await at(KEYS_TTL_MS + 1000 + REFETCH_MIN_MS)).status).toBe(200); // one retry
			expect(target.jwksFetches()).toBe(first + 2);
		});

		it('fails closed (503) once the cached keys are older than the grace period', async () => {
			vi.useFakeTimers({ toFake: ['Date'] });
			expect((await at(0)).status).toBe(200);
			target.setJwksAvailable(false);
			expect((await at(KEYS_STALE_GRACE_MS + 1000)).status).toBe(503);
			expect(target.forwarded()).toHaveLength(1);
			const fetches = target.jwksFetches();
			expect((await at(KEYS_STALE_GRACE_MS + 2000)).status).toBe(503);
			expect(target.jwksFetches()).toBe(fetches);
		});

		it('recovers once the JWKS is reachable again', async () => {
			vi.useFakeTimers({ toFake: ['Date'] });
			expect((await at(0)).status).toBe(200);
			target.setJwksAvailable(false);
			expect((await at(KEYS_STALE_GRACE_MS + 1000)).status).toBe(503);
			target.setJwksAvailable(true);
			expect((await at(KEYS_STALE_GRACE_MS + 1000 + REFETCH_MIN_MS)).status).toBe(200);
			const fetches = target.jwksFetches();
			expect((await at(KEYS_STALE_GRACE_MS + 2000 + REFETCH_MIN_MS)).status).toBe(200);
			expect(target.jwksFetches()).toBe(fetches);
		});

		it('a cold start that cannot reach the JWKS backs off instead of fetching on every request', async () => {
			vi.useFakeTimers({ toFake: ['Date'] });
			target.setJwksAvailable(false);
			expect((await at(0)).status).toBe(503);
			const fetches = target.jwksFetches();
			expect((await at(1000)).status).toBe(503);
			expect(target.jwksFetches()).toBe(fetches);
			target.setJwksAvailable(true);
			expect((await at(REFETCH_MIN_MS + 1)).status).toBe(200);
		});
	});

	describe('gateway contract: per-tool scopes (D7)', () => {
		const SCOPES = { list_invoices: ['invoices:read'], approve_invoice: ['invoices:write'], audit: ['invoices:read', 'audit'] };
		const callTool = (name: string, id: unknown = 1) => ({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: {} } });
		const toolsReply = (id: unknown = 1) => ({
			jsonrpc: '2.0',
			id,
			result: { tools: ['list_invoices', 'approve_invoice', 'audit', 'ping'].map((name) => ({ name, inputSchema: { type: 'object' } })) },
		});
		const reader = () => target.token({ scope: `${target.scope} invoices:read` });

		it('advertises the scopes tools declare in the protected-resource metadata', async () => {
			await target.setToolScopes(SCOPES);
			const body = (await (await target.call('/.well-known/oauth-protected-resource')).json()) as Record<string, unknown>;
			expect(body.scopes_supported).toEqual([target.scope, 'audit', 'invoices:read', 'invoices:write']);
		});

		it('forwards a call the token covers, and calls to tools that declare no scope', async () => {
			await target.setToolScopes(SCOPES);
			expect((await target.call('/mcp', mcpPost(await reader(), callTool('list_invoices')))).status).toBe(200);
			expect((await target.call('/mcp', mcpPost(await reader(), callTool('ping')))).status).toBe(200);
			expect(target.forwarded()).toHaveLength(2);
			expect(target.forwarded()[0].headers.get('x-builduo-scopes')).toBe(`${target.scope} invoices:read`);
		});

		it('refuses a call outside the token scopes with 403 insufficient_scope, before the app sees it', async () => {
			await target.setToolScopes(SCOPES);
			for (const tool of ['approve_invoice', 'audit']) {
				const res = await target.call('/mcp', mcpPost(await reader(), callTool(tool)));
				expect(res.status, tool).toBe(403);
				const challenge = res.headers.get('www-authenticate')!;
				expect(challenge).toContain('error="insufficient_scope"');
				expect(challenge).toContain(`resource_metadata="${prm}"`);
				expect(challenge).toMatch(tool === 'audit' ? /scope="[^"]*\baudit\b/ : /scope="[^"]*invoices:write/);
				expect(((await res.json()) as Record<string, unknown>).error).toBe('insufficient_scope');
			}
			expect(target.forwarded()).toHaveLength(0);
		});

		it('refuses a whole batch when one call in it is out of scope', async () => {
			await target.setToolScopes(SCOPES);
			const res = await target.call('/mcp', mcpPost(await reader(), [callTool('list_invoices', 1), callTool('approve_invoice', 2)]));
			expect(res.status).toBe(403);
			expect(target.forwarded()).toHaveLength(0);
		});

		it('hides tools the caller cannot call from tools/list (JSON and SSE answers)', async () => {
			await target.setToolScopes(SCOPES);
			target.setAppResponse(() => Response.json(toolsReply()));
			const res = await target.call('/mcp', mcpPost(await reader(), list));
			const names = ((await res.json()) as any).result.tools.map((t: { name: string }) => t.name);
			expect(names).toEqual(['list_invoices', 'ping']);

			target.setAppResponse(
				() => new Response(`event: message\ndata: ${JSON.stringify(toolsReply())}\n\n`, { headers: { 'Content-Type': 'text/event-stream' } }),
			);
			const sse = await (await target.call('/mcp', mcpPost(await reader(), list))).text();
			const data = JSON.parse(sse.split('\n').find((l) => l.startsWith('data:'))!.slice(5));
			expect(data.result.tools.map((t: { name: string }) => t.name)).toEqual(['list_invoices', 'ping']);
		});

		it('shows every tool to a caller holding every scope', async () => {
			await target.setToolScopes(SCOPES);
			target.setAppResponse(() => Response.json(toolsReply()));
			const all = await target.token({ scope: `${target.scope} invoices:read invoices:write audit` });
			const names = ((await (await target.call('/mcp', mcpPost(all, list))).json()) as any).result.tools.map((t: { name: string }) => t.name);
			expect(names).toEqual(['list_invoices', 'approve_invoice', 'audit', 'ping']);
			expect((await target.call('/mcp', mcpPost(all, callTool('approve_invoice')))).status).toBe(200);
		});

		it('leaves tools/list untouched when no tool declares a scope', async () => {
			await target.setToolScopes({});
			target.setAppResponse(() => Response.json(toolsReply()));
			const names = ((await (await target.call('/mcp', mcpPost(await target.token(), list))).json()) as any).result.tools.map(
				(t: { name: string }) => t.name,
			);
			expect(names).toHaveLength(4);
			expect((await target.call('/mcp', mcpPost(await target.token(), callTool('approve_invoice')))).status).toBe(200);
		});

		it('refuses a body it cannot parse (400) instead of forwarding it unchecked', async () => {
			await target.setToolScopes(SCOPES);
			const init = mcpPost(await reader(), {});
			const res = await target.call('/mcp', { ...init, body: '{"jsonrpc":"2.0","method":"tools/call",' });
			expect(res.status).toBe(400);
			expect(target.forwarded()).toHaveLength(0);
		});

		it('treats tool names that are Object.prototype keys as ordinary unscoped tools', async () => {
			await target.setToolScopes(SCOPES);
			for (const name of ['constructor', 'toString', '__proto__', 'hasOwnProperty']) {
				const res = await target.call('/mcp', mcpPost(await reader(), callTool(name)));
				expect(res.status, name).toBe(200);
			}
		});

		it('filters SSE events whose JSON spans several data lines, with CRLF line ends', async () => {
			await target.setToolScopes(SCOPES);
			const json = JSON.stringify(toolsReply(), null, 2).split('\n');
			const event = ['event: message', ...json.map((l) => `data: ${l}`)].join('\r\n') + '\r\n\r\n';
			target.setAppResponse(() => new Response(event, { headers: { 'Content-Type': 'text/event-stream' } }));
			const sse = await (await target.call('/mcp', mcpPost(await reader(), list))).text();
			expect(sse).not.toContain('approve_invoice');
			const data = JSON.parse(sse.split('\n').find((l) => l.startsWith('data:'))!.slice(5));
			expect(data.result.tools.map((t: { name: string }) => t.name)).toEqual(['list_invoices', 'ping']);
		});

		it('answers 502 instead of passing on a tool list it cannot read (JSON or SSE)', async () => {
			await target.setToolScopes(SCOPES);
			target.setAppResponse(() => new Response('{"tools": [approve_invoice', { headers: { 'Content-Type': 'application/json' } }));
			const res = await target.call('/mcp', mcpPost(await reader(), list));
			expect(res.status).toBe(502);
			expect(await res.text()).not.toContain('approve_invoice');

			target.setAppResponse(() => new Response('data: {"result": approve_invoice\n\n', { headers: { 'Content-Type': 'text/event-stream' } }));
			const sse = await target.call('/mcp', mcpPost(await reader(), list));
			expect(sse.status).toBe(502);
			expect(await sse.text()).not.toContain('approve_invoice');
		});

		if (target.revokeScope) {
			it('stops honouring a revoked scope once the config refreshes, although the token still carries it', async () => {
				await target.setToolScopes(SCOPES);
				const token = await reader();
				expect((await target.call('/mcp', mcpPost(token, callTool('list_invoices')))).status).toBe(200);
				await target.revokeScope!('invoices:read');
				expect((await target.call('/mcp', mcpPost(token, callTool('list_invoices')))).status).toBe(403);
				target.setAppResponse(() => Response.json(toolsReply()));
				const names = ((await (await target.call('/mcp', mcpPost(token, list))).json()) as any).result.tools.map((t: { name: string }) => t.name);
				expect(names).toEqual(['ping']);
				// The app is told the caller's scopes as they are now
				expect(target.forwarded().at(-1)!.headers.get('x-builduo-scopes')).toBe(target.scope);
			});
		}
	});
}
