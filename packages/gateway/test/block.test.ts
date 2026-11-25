import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createGateway, type GatewayApp, type ToolCallBlock } from '../src/core.js';
import { clearJwksCache } from '../src/jwks.js';
import { mockProvider, type MockProvider } from './mock-oidc.js';

/**
 * `blockToolCalls`: a deployment refuses an app's tool calls for a while (Builduo: a usage limit
 * reached, a paused app). tools/call gets a tool error the AI client passes on and never reaches
 * the app or the call records; tools/list and other methods still go through.
 */
const APP_URL = 'https://tools.example.test';
const SECRET = 'g'.repeat(64);

let idp: MockProvider;
let forwarded: Request[];
let recorded: number;
let block: ToolCallBlock | null;

const BLOCK: ToolCallBlock = {
	code: 'USAGE_LIMIT_REACHED',
	message: 'This app has reached its monthly limit. The owner can upgrade or raise the cap at https://builduo.test/usage',
};

function gateway() {
	const app: GatewayApp = {
		appUrl: APP_URL,
		mcpPath: '/mcp',
		secrets: [SECRET],
		tenant: 'default',
		forward: async (req) => {
			forwarded.push(req.clone());
			const body: any = await req.json();
			return Response.json({ jsonrpc: '2.0', id: body.id, result: { tools: [{ name: 'lookup' }] } });
		},
	};
	return createGateway({
		issuer: idp.issuer,
		jwksUrl: idp.jwksUrl,
		resolveApp: async () => app,
		blockToolCalls: () => block,
		onToolCalls: async () => {
			recorded++;
		},
	});
}

async function post(body: unknown) {
	const token = await idp.token({ aud: APP_URL, scope: 'openid' });
	return gateway().fetch(
		new Request(`${APP_URL}/mcp`, {
			method: 'POST',
			headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
			body: typeof body === 'string' ? body : JSON.stringify(body),
		}),
	);
}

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

beforeEach(() => {
	clearJwksCache();
	forwarded = [];
	recorded = 0;
	block = BLOCK;
});

describe('blocked tool calls', () => {
	it('answers tools/call with a tool error naming the reason and the fix, without reaching the app', async () => {
		const res = await post({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'lookup', arguments: {} } });
		expect(res.status).toBe(200);
		const reply: any = await res.json();
		expect(reply).toMatchObject({ jsonrpc: '2.0', id: 7, result: { isError: true, structuredContent: { error: 'USAGE_LIMIT_REACHED' } } });
		expect(reply.result.content[0].text).toBe(`USAGE_LIMIT_REACHED: ${BLOCK.message}`);
		expect(forwarded).toHaveLength(0);
		expect(recorded).toBe(0);
	});

	it('still serves tools/list and other methods', async () => {
		const res = await post({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
		expect(res.status).toBe(200);
		expect(((await res.json()) as any).result.tools).toEqual([{ name: 'lookup' }]);
		expect(forwarded).toHaveLength(1);
	});

	it('answers a batch per message: the calls refused, other requests told to come alone', async () => {
		const res = await post([
			{ jsonrpc: '2.0', id: 1, method: 'tools/list' },
			{ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'lookup' } },
			{ jsonrpc: '2.0', method: 'notifications/initialized' },
		]);
		const replies: any = await res.json();
		expect(replies).toHaveLength(2);
		expect(replies[0]).toMatchObject({ id: 1, error: { code: -32600 } });
		expect(replies[1]).toMatchObject({ id: 2, result: { isError: true } });
		expect(forwarded).toHaveLength(0);
	});

	it('refuses a body it cannot read instead of forwarding it', async () => {
		const res = await post('{not json');
		expect(res.status).toBe(400);
		expect(forwarded).toHaveLength(0);
	});

	it('lets calls through (and records them) when nothing is blocked', async () => {
		block = null;
		const res = await post({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'lookup', arguments: {} } });
		expect(res.status).toBe(200);
		expect(forwarded).toHaveLength(1);
		expect(recorded).toBe(1);
	});
});
