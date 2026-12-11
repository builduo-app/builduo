import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { AppBuilder, createPgVectors, defineTools, signGatewayHeaders, tool, type ModuleConfig } from '@builduo/framework';
import { createAnthropicClient, createDiskStorage, createMemoryVectorStore, createNodeApp, createOpenAiCompatibleClient, createS3Storage, openDatabase, optionsFromEnv } from '../src/index.js';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'builduo-node-'));
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

describe('ctx.storage on disk', () => {
	it('puts, gets, lists by prefix with a cursor, and deletes', async () => {
		const s = createDiskStorage(path.join(tmp, 'store'));
		await s.put('invoices/2026/a.txt', 'alpha', { contentType: 'text/plain', metadata: { owner: 'ada' } });
		await s.put('invoices/2026/b.txt', new TextEncoder().encode('beta'));
		await s.put('other/c.txt', 'gamma');

		const a = await s.get('invoices/2026/a.txt');
		expect(await a!.text()).toBe('alpha');
		expect(a).toMatchObject({ size: 5, contentType: 'text/plain', metadata: { owner: 'ada' } });
		expect(await new Response(a!.body).text()).toBe('alpha');
		expect(await s.get('missing.txt')).toBeNull();

		const first = await s.list({ prefix: 'invoices/', limit: 1 });
		expect(first.objects.map((o) => o.key)).toEqual(['invoices/2026/a.txt']);
		const second = await s.list({ prefix: 'invoices/', limit: 1, cursor: first.cursor });
		expect(second.objects.map((o) => o.key)).toEqual(['invoices/2026/b.txt']);
		expect(second.cursor).toBeUndefined();

		await s.delete('invoices/2026/a.txt');
		expect(await s.get('invoices/2026/a.txt')).toBeNull();
	});

	it('refuses keys that would leave the folder', async () => {
		const s = createDiskStorage(path.join(tmp, 'store2'));
		for (const key of ['../escape', '/abs', 'a/../../b', 'a//b', 'a\\b', '']) {
			await expect(s.put(key, 'x')).rejects.toThrow(/valid key|non-empty/);
		}
	});
});

describe('ctx.storage on S3', () => {
	it('signs path-style requests and reads list results', async () => {
		const seen: Request[] = [];
		const store = new Map<string, { body: Uint8Array; type: string | null; meta: string | null }>();
		const fakeS3 = async (input: RequestInfo | URL, init?: RequestInit) => {
			const req = input instanceof Request ? input : new Request(String(input), init);
			seen.push(req.clone());
			const url = new URL(req.url);
			const key = decodeURIComponent(url.pathname.replace(/^\/my-bucket\/?/, ''));
			if (req.method === 'PUT') {
				store.set(key, { body: new Uint8Array(await req.arrayBuffer()), type: req.headers.get('content-type'), meta: req.headers.get('x-amz-meta-owner') });
				return new Response(null, { status: 200 });
			}
			if (req.method === 'DELETE') {
				store.delete(key);
				return new Response(null, { status: 204 });
			}
			if (url.searchParams.get('list-type') === '2') {
				const prefix = url.searchParams.get('prefix') ?? '';
				const items = [...store.keys()].filter((k) => k.startsWith(prefix)).sort();
				const xml = `<ListBucketResult><IsTruncated>false</IsTruncated>${items
					.map((k) => `<Contents><Key>${k.replace(/&/g, '&amp;')}</Key><Size>${store.get(k)!.body.byteLength}</Size><LastModified>2026-11-24T00:00:00.000Z</LastModified></Contents>`)
					.join('')}</ListBucketResult>`;
				return new Response(xml, { headers: { 'content-type': 'application/xml' } });
			}
			const hit = store.get(key);
			if (!hit) return new Response('NoSuchKey', { status: 404 });
			const headers: Record<string, string> = { 'content-length': String(hit.body.byteLength) };
			if (hit.type) headers['content-type'] = hit.type;
			if (hit.meta) headers['x-amz-meta-owner'] = hit.meta;
			return new Response(hit.body, { headers });
		};
		const s = createS3Storage({
			endpoint: 'https://s3.example.test/',
			bucket: 'my-bucket',
			accessKeyId: 'AKIDEXAMPLE',
			secretAccessKey: 'test-secret-not-real',
			region: 'us-east-1',
			fetch: fakeS3 as typeof fetch,
		});

		await s.put('reports/q1 & q2.csv', 'a,b', { contentType: 'text/csv', metadata: { owner: 'ada' } });
		expect(seen[0].url).toBe('https://s3.example.test/my-bucket/reports/q1%20%26%20q2.csv');
		expect(seen[0].headers.get('authorization')).toMatch(/^AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE\/\d{8}\/us-east-1\/s3\/aws4_request/);

		const file = await s.get('reports/q1 & q2.csv');
		expect(await file!.text()).toBe('a,b');
		expect(file).toMatchObject({ contentType: 'text/csv', metadata: { owner: 'ada' } });
		expect(await s.get('nope')).toBeNull();

		expect((await s.list({ prefix: 'reports/' })).objects.map((o) => o.key)).toEqual(['reports/q1 & q2.csv']);
		await s.delete('reports/q1 & q2.csv');
		expect((await s.list()).objects).toEqual([]);
	});
});

describe('ctx.ai', () => {
	it('calls any OpenAI-compatible API for text and embeddings', async () => {
		const calls: { url: string; body: any; auth: string | null }[] = [];
		const fakeFetch = (async (url: string, init: RequestInit) => {
			calls.push({ url, body: JSON.parse(String(init.body)), auth: new Headers(init.headers).get('authorization') });
			if (url.endsWith('/chat/completions')) return Response.json({ choices: [{ message: { content: 'Bonjour' } }] });
			return Response.json({ data: [{ index: 1, embedding: [0, 1] }, { index: 0, embedding: [1, 0] }] });
		}) as unknown as typeof fetch;
		const ai = createOpenAiCompatibleClient({ baseUrl: 'http://localhost:11434/v1/', apiKey: 'k', model: 'llama3', fetch: fakeFetch });

		expect(await ai.generate({ system: 'Be French.', prompt: 'Hello' })).toEqual({ text: 'Bonjour' });
		expect(calls[0]).toEqual({
			url: 'http://localhost:11434/v1/chat/completions',
			auth: 'Bearer k',
			body: { model: 'llama3', messages: [{ role: 'system', content: 'Be French.' }, { role: 'user', content: 'Hello' }] },
		});
		expect(await ai.embed(['a', 'b'])).toEqual([[1, 0], [0, 1]]);
		expect(calls[1].body).toEqual({ model: 'text-embedding-3-small', input: ['a', 'b'] });
	});

	it('calls Claude through the Anthropic SDK, and says where embeddings come from', async () => {
		const requests: any[] = [];
		const ai = createAnthropicClient({
			client: {
				messages: {
					create: async (params) => {
						requests.push(params);
						return { content: [{ type: 'text', text: 'Hi ' }, { type: 'text', text: 'there' }], stop_reason: 'end_turn' };
					},
				},
			},
		});
		expect(await ai.generate({ messages: [{ role: 'system', content: 'Short.' }, { role: 'user', content: 'Hey' }] })).toEqual({ text: 'Hi there' });
		expect(requests[0]).toEqual({ model: 'claude-opus-5-5', max_tokens: 16000, system: 'Short.', messages: [{ role: 'user', content: 'Hey' }] });
		await expect(ai.embed(['x'])).rejects.toThrow(/no embeddings API/);
	});

	it('reads the provider from env vars', () => {
		expect(optionsFromEnv({ AI_PROVIDER: 'anthropic', AI_MODEL: 'claude-sonnet-5-5' }).ai).toMatchObject({ provider: 'anthropic', model: 'claude-sonnet-5-5' });
		expect(() => optionsFromEnv({ AI_PROVIDER: 'other' })).toThrow(/openai or anthropic/);
		expect(optionsFromEnv({ S3_BUCKET: 'b', S3_REGION: 'eu-west-1' }).storage).toMatchObject({ bucket: 'b', endpoint: 'https://s3.eu-west-1.amazonaws.com' });
	});
});

describe('ctx.vectors', () => {
	const items = [
		{ id: 'cat', vector: [1, 0, 0], metadata: { kind: 'animal' } },
		{ id: 'dog', vector: [0.9, 0.1, 0], metadata: { kind: 'animal' } },
		{ id: 'car', vector: [0, 0, 1], metadata: { kind: 'thing' } },
	];

	it('ranks by cosine similarity in memory, per namespace, with metadata filters', async () => {
		const v = createMemoryVectorStore().forNamespace('t1');
		await v.upsert(items);
		const top = await v.query([1, 0, 0], { topK: 2 });
		expect(top.map((m) => m.id)).toEqual(['cat', 'dog']);
		expect((await v.query([1, 0, 0], { filter: { kind: 'thing' } })).map((m) => m.id)).toEqual(['car']);
		expect(await v.query([1, 0, 0], { namespace: 'other' })).toEqual([]);
		await v.delete(['cat']);
		expect((await v.query([1, 0, 0], { topK: 1 }))[0].id).toBe('dog');
	});

	it('uses pgvector on PGlite through the framework implementation', async () => {
		const database = await openDatabase('pglite:memory');
		try {
			const v = createPgVectors(() => database.db, 't1');
			await v.upsert(items);
			const top = await v.query([1, 0, 0], { topK: 2 });
			expect(top.map((m) => m.id)).toEqual(['cat', 'dog']);
			expect(top[0].score).toBeCloseTo(1);
			expect((await v.query([1, 0, 0], { filter: { kind: 'thing' } })).map((m) => m.id)).toEqual(['car']);
		} finally {
			await database.close();
		}
		// Starting PGlite with pgvector takes seconds on a loaded CI runner (5.5s seen), under 1s here
	}, 30_000);
});

describe('the runtime', () => {
	const SECRET = 'q'.repeat(64);
	const handled: unknown[] = [];
	let failures = 0;

	const jobs: ModuleConfig = {
		name: 'jobs',
		env: [],
		dependencies: [],
		services: [
			{
				inputSchema: z.object({ n: z.number() }),
				outputSchema: z.object({}),
				exposure: { queue: { name: 'work' } },
				handler: async (ctx, raw) => {
					const input = raw as { n: number };
					if (input.n < 0 && failures++ < 1) throw new Error('flaky');
					handled.push(input);
					await ctx.storage.put(`done/${input.n}.txt`, 'ok');
					return {};
				},
			},
		],
	};
	const tools = defineTools([
		tool({
			name: 'enqueue',
			description: 'Queue a job',
			input: z.object({ n: z.number() }),
			handler: async (input, ctx) => {
				await ctx.enqueue('work', { n: input.n });
				return { queued: true };
			},
		}),
	]);
	const worker = (() => {
		const built = new AppBuilder().build({ modules: [tools, jobs], features: { mcp: true } });
		return { fetch: built.app.fetch, queue: built.queue, scheduled: built.scheduled };
	})();

	async function callTool(app: Awaited<ReturnType<typeof createNodeApp>>, n: number) {
		const headers = await signGatewayHeaders(
			{ id: 'u1', email: 'u1@example.test', name: 'U', scopes: [], clientId: 'c', tenant: 't' },
			{ secret: SECRET, method: 'POST', path: '/mcp' },
		);
		const res = await app.fetch(
			new Request('http://localhost/mcp', {
				method: 'POST',
				headers: { ...headers, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
				body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'enqueue', arguments: { n } } }),
			}),
		);
		expect(res.status).toBe(200);
		expect(await res.text()).toContain('queued');
	}

	it('runs ctx.enqueue jobs in process, retrying a failed one', async () => {
		const storageDir = path.join(tmp, 'runtime-store');
		const app = await createNodeApp(worker, { env: { BUILDUO_GATEWAY_SECRET: SECRET }, storage: { dir: storageDir } });
		await callTool(app, 1);
		await callTool(app, -1);
		await app.idle();
		expect(handled).toEqual(expect.arrayContaining([{ n: 1 }, { n: -1 }]));
		expect(failures).toBe(2);
		expect(fs.readFileSync(path.join(storageDir, 'objects/done/1.txt'), 'utf8')).toBe('ok');
		await app.close();
	});

	it('refuses /mcp calls the gateway did not sign', async () => {
		const app = await createNodeApp(worker, { env: { BUILDUO_GATEWAY_SECRET: SECRET }, storage: { dir: path.join(tmp, 's3') } });
		const res = await app.fetch(new Request('http://localhost/mcp', { method: 'POST', body: '{}' }));
		expect(res.status).toBe(401);
		await app.close();
	});
});
