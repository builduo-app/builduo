/** Forgetting someone who deletes their account. */
import { afterAll, beforeAll, expect, it } from 'vitest';
import type { IssuerEnv } from '../src/config.js';
import issuerWorker, { accounts } from '../src/worker.js';
import { APP_URL, Browser, claimsOf, exchange, freshDb, fullFlow, ISSUER_URL, testIssuer, type TestIssuer } from './harness.js';

let db: D1Database;
let dispose: () => Promise<void>;
let t: TestIssuer;
beforeAll(async () => {
	({ db, dispose } = await freshDb());
	t = await testIssuer(db);
});
afterAll(() => dispose());

const remove = (id: string, method = 'DELETE') => accounts.fetch(new Request(`https://issuer/users/${id}`, { method }), { ISSUER_DB: db } as IssuerEnv);
const connect = (email: string) => fullFlow(t, { email, browser: new Browser((r) => t.issuer.fetch(r)), scope: 'openid email offline_access mcp:tools' });
const refresh = ({ client, tokens }: Awaited<ReturnType<typeof connect>>) =>
	exchange(t, { grant_type: 'refresh_token', refresh_token: tokens.body.refresh_token, client_id: client.client_id, resource: APP_URL });
const idOf = (person: Awaited<ReturnType<typeof connect>>) => claimsOf(person.tokens.body.access_token).sub as string;

it('forgets one person everywhere, and leaves the others', async () => {
	const [ada, bob] = [await connect('ada@acme.test'), await connect('bob@acme.test')];
	expect((await remove(idOf(ada))).status).toBe(204);
	expect((await remove(idOf(ada))).status).toBe(204);

	expect((await refresh(ada)).body.error).toBe('invalid_grant');
	expect((await refresh(bob)).status).toBe(200);
	const { results: tables } = await db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%'").all<{ name: string }>();
	for (const { name } of tables) {
		const rows = JSON.stringify((await db.prepare(`SELECT * FROM ${name}`).all()).results);
		expect(rows, name).not.toContain('ada@acme.test');
		expect(rows, name).not.toContain(idOf(ada));
	}
	// Their browser is signed out too, and coming back makes someone new.
	const again = await connect('ada@acme.test');
	expect(idOf(again)).not.toBe(idOf(ada));
});

it("doesn't let someone blocked back in", async () => {
	const eve = await connect('eve@acme.test');
	await db.prepare('UPDATE users SET blocked_at = 1 WHERE id = ?').bind(idOf(eve)).run();
	await remove(idOf(eve));
	expect(await db.prepare('SELECT blocked_at FROM users WHERE id = ?').bind(idOf(eve)).first()).toEqual({ blocked_at: 1 });
	expect((await refresh(eve)).body.error).toBe('invalid_grant');
});

it('answers only that, and never from the internet', async () => {
	const bob = await connect('bob@acme.test');
	expect((await remove(idOf(bob), 'GET')).status).toBe(404);
	expect((await remove('someone')).status).toBe(404);
	const env = { ISSUER_DB: db, ISSUER_URL, ISSUER_SIGNING_KEY: t.options.signingKey, RESOURCES: APP_URL, ALLOWED_EMAILS: 'a@b.test', MAIL_FROM: 'a@b.test', MAIL: { send: async () => {} } } as unknown as IssuerEnv;
	expect((await issuerWorker.fetch(new Request(`${ISSUER_URL}/users/${idOf(bob)}`, { method: 'DELETE' }), env)).status).toBe(404);
	expect((await refresh(bob)).status).toBe(200);
});
