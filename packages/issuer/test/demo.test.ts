/** The demo account: one address that signs in with a password, for app directory reviewers. */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { optionsProblem } from '../src/config.js';
import { LIMIT_PASSWORD_PER_IP } from '../src/issuer.js';
import { allow, APP_URL, authorizeUrl, Browser, claimsOf, codeFrom, exchange, freshDb, hidden, pkce, REDIRECT, registerClient, testIssuer, type TestIssuer } from './harness.js';

const demoAccount = { email: 'reviewer@example.com', password: 'a-generated-demo-password' };

let db: D1Database;
let dispose: () => Promise<void>;
let t: TestIssuer;

beforeAll(async () => {
	({ db, dispose } = await freshDb());
});
afterAll(() => dispose());
beforeEach(async () => {
	await db.prepare('DELETE FROM rate_limits').run();
	t = await testIssuer(db, { demoAccount });
});

const newBrowser = () => new Browser((r) => t.issuer.fetch(r));

/** Type an address in the sign-in form, as a client's authorize request leads to it. */
async function typeAddress(browser: Browser, email: string) {
	const { body: client } = await registerClient(t);
	const { verifier, challenge } = await pkce();
	const toSignIn = await browser.get(authorizeUrl({ client_id: client.client_id, code_challenge: challenge, scope: 'openid email mcp:tools' }));
	const form = await (await browser.get(toSignIn.headers.get('location')!)).text();
	expect(form).not.toContain('type="password"');
	const page = await browser.post('/sign-in', { csrf: hidden(form, 'csrf'), request: hidden(form, 'request'), email });
	return { client, verifier, html: await page.text() };
}

describe('the demo account', () => {
	it('signs in with its password, without an email', async () => {
		const browser = newBrowser();
		const { client, verifier, html } = await typeAddress(browser, 'Reviewer@Example.com');
		const fields = { csrf: hidden(html, 'csrf'), request: hidden(html, 'request') };

		const wrong = await browser.post('/sign-in/password', { ...fields, password: 'not-it' });
		expect(wrong.status).toBe(401);
		expect(await wrong.text()).toContain('That password is not right');

		const right = await browser.post('/sign-in/password', { ...fields, password: demoAccount.password });
		expect(right.status).toBe(302);
		const { code } = codeFrom(await allow(browser, await browser.get(right.headers.get('location')!)));
		const { body } = await exchange(t, { grant_type: 'authorization_code', code, code_verifier: verifier, client_id: client.client_id, redirect_uri: REDIRECT, resource: APP_URL });
		expect(claimsOf(body.access_token).email).toBe('reviewer@example.com');
		expect(t.mail).toEqual([]);
	});

	it('leaves everyone else on the email link', async () => {
		const { html } = await typeAddress(newBrowser(), 'ada@acme.test');
		expect(html).not.toContain('type="password"');
		expect(t.mail).toHaveLength(1);
	});

	it('refuses a post from another site, and too many guesses', async () => {
		const browser = newBrowser();
		const { html } = await typeAddress(browser, demoAccount.email);
		const post = (csrf: string, password: string) => browser.post('/sign-in/password', { csrf, password });
		expect((await post('forged', demoAccount.password)).status).toBe(403);
		for (let i = 0; i < LIMIT_PASSWORD_PER_IP; i++) expect((await post(hidden(html, 'csrf'), `guess-${i}`)).status).toBe(401);
		expect((await post(hidden(html, 'csrf'), demoAccount.password)).status).toBe(429);
	});

	it("doesn't exist unless it is set up, and needs a long password", async () => {
		t = await testIssuer(db);
		const browser = newBrowser();
		await browser.get('/sign-in');
		expect((await browser.post('/sign-in/password', { password: demoAccount.password })).status).toBe(405);
		expect(optionsProblem(t.options)).toBeNull();
		expect(optionsProblem({ ...t.options, demoAccount: { ...demoAccount, password: 'short' } })).toContain('at least 20');
		expect(optionsProblem({ ...t.options, demoAccount: { ...demoAccount, email: '' } })).toContain('both');
	});
});
