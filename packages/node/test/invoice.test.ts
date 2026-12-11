import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { pushSchema } from 'drizzle-kit/api';
import { sql } from 'drizzle-orm';
import type { PgDatabase } from 'drizzle-orm/pg-core';
import gatewayWorker, { clearDiscoveryCache, type GatewayEnv } from '../../gateway/src/worker.js';
import { clearJwksCache } from '../../gateway/src/jwks.js';
import { mockProvider, type MockProvider } from '../../gateway/test/mock-oidc.js';
import invoiceApp from '../../create-builduo-app/templates/invoice-tracker/src/index.js';
import * as invoiceSchema from '../../create-builduo-app/templates/invoice-tracker/src/db/schema.js';
import { createNodeApp, type NodeApp } from '../src/index.js';

/**
 * The exit path (D34, plan 4.6): the invoice template, unchanged, on @builduo/node, with the
 * open-source gateway signing identity headers in front and a mock OIDC provider. Runs on PGlite
 * always and on a Postgres server when TEST_DATABASE_URL is set (CI provides one).
 */
const APP_URL = 'https://invoices.self-hosted.test';
const SECRET = 'n'.repeat(64);
const yesterday = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
const nextMonth = new Date(Date.now() + 30 * 86_400_000).toISOString().slice(0, 10);

const databases: [string, string | undefined][] = [
	['PGlite', 'pglite:memory'],
	['Postgres', process.env.TEST_DATABASE_URL],
];

let idp: MockProvider;

beforeAll(async () => {
	idp = await mockProvider();
	clearJwksCache();
	clearDiscoveryCache();
	const realFetch = globalThis.fetch;
	vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
		const req = input instanceof Request ? input : new Request(String(input), init);
		return (await idp.handle(req)) ?? realFetch(input, init);
	});
});

afterAll(() => {
	vi.restoreAllMocks();
});

for (const [label, url] of databases) {
	describe.skipIf(!url)(`the invoice template on @builduo/node (${label})`, () => {
		let app: NodeApp;
		const emails: { to: string; text: string }[] = [];

		beforeAll(async () => {
			app = await createNodeApp(invoiceApp, {
				database: url,
				env: { BUILDUO_GATEWAY_SECRET: SECRET },
				notify: async (user, message) => {
					emails.push({ to: typeof user === 'string' ? user : 'id' in user ? user.id : `#${user.channel}`, text: typeof message === 'string' ? message : message.text });
					return { id: `mail-${emails.length}`, status: 'sent' };
				},
			});
			const db = app.database!.db as unknown as PgDatabase<any>;
			if (label === 'Postgres') await db.execute(sql`DROP TABLE IF EXISTS invoices`);
			// drizzle-kit's pushSchema reads `.rows` (PGlite and node-postgres); postgres-js returns the rows
			const forPush = { execute: async (q: never) => { const r: any = await db.execute(q); return Array.isArray(r) ? { rows: r } : r; } };
			const push = await pushSchema(invoiceSchema, forPush as unknown as PgDatabase<any>);
			await push.apply();
		}, 60_000);

		afterAll(async () => {
			await app?.close();
		});

		const env = (): GatewayEnv => ({
			OIDC_ISSUER: idp.issuer,
			PUBLIC_URL: APP_URL,
			OIDC_REQUIRED_SCOPE: 'mcp:tools',
			BUILDUO_GATEWAY_SECRET: SECRET,
			APP: { fetch: (req) => app.fetch(req) },
		});

		let id = 0;
		async function mcp(sub: string, method: string, params?: unknown, headers: Record<string, string> = {}) {
			const token = await idp.token({ aud: APP_URL, sub, scope: 'mcp:tools', email: `${sub}@example.test` });
			const res = await gatewayWorker.fetch(
				new Request(`${APP_URL}/mcp`, {
					method: 'POST',
					headers: {
						Authorization: `Bearer ${token}`,
						'Content-Type': 'application/json',
						Accept: 'application/json, text/event-stream',
						...headers,
					},
					body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, ...(params ? { params } : {}) }),
				}),
				env(),
			);
			expect(res.status).toBe(200);
			const text = await res.text();
			const data = text.startsWith('event:') ? text.split('\n').find((l) => l.startsWith('data:'))!.slice(5) : text;
			return JSON.parse(data);
		}

		async function tool(sub: string, name: string, args: Record<string, unknown> = {}, headers: Record<string, string> = {}) {
			const reply = await mcp(sub, 'tools/call', { name, arguments: args }, headers);
			expect(reply.error).toBeUndefined();
			expect(reply.result.isError ?? false).toBe(false);
			return JSON.parse(reply.result.content[0].text);
		}

		it('lists the template tools', async () => {
			const reply = await mcp('ada', 'tools/list');
			expect(reply.result.tools.map((t: { name: string }) => t.name).sort()).toEqual(['add_invoice', 'list_invoices', 'list_overdue', 'mark_paid']);
		});

		it('adds, lists, finds overdue, emails, marks paid — per person', async () => {
			const { invoice: overdue } = await tool('ada', 'add_invoice', { client: 'Acme', amount: 120, currency: 'eur', dueDate: yesterday });
			expect(overdue).toMatchObject({ client: 'Acme', amount: 120, currency: 'EUR', paid: false, userId: 'ada' });
			await tool('ada', 'add_invoice', { client: 'Globex', amount: 50, dueDate: nextMonth });

			expect((await tool('ada', 'list_invoices')).invoices).toHaveLength(2);

			const late = await tool('ada', 'list_overdue', { notify: true });
			expect(late.overdue.map((i: { client: string }) => i.client)).toEqual(['Acme']);
			expect(late.emailed).toBe(true);
			expect(emails).toEqual([{ to: 'ada', text: `- Acme: 120 EUR, due ${yesterday}` }]);

			const { invoice: paid } = await tool('ada', 'mark_paid', { id: overdue.id });
			expect(paid.paid).toBe(true);
			expect((await tool('ada', 'list_invoices', { unpaidOnly: true })).invoices.map((i: { client: string }) => i.client)).toEqual(['Globex']);

			// Someone else sees none of it, even claiming to be ada in a header
			expect((await tool('bob', 'list_invoices', {}, { 'X-Builduo-User-Id': 'ada' })).invoices).toEqual([]);
		});
	});
}
