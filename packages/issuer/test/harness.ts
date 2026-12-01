/**
 * Test harness: a real local D1 from Miniflare with the package's migrations applied, an issuer
 * over it, a browser that keeps cookies, captured mail, and an OAuth client that runs the
 * authorization-code + PKCE flow the way an MCP client does.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Miniflare } from 'miniflare';
import { createIssuer, type Issuer } from '../src/issuer.js';
import { generateSigningKey } from '../src/keys.js';
import type { IssuerOptions, SignInMail } from '../src/config.js';
import { b64url } from '../src/util.js';

const here = path.dirname(fileURLToPath(import.meta.url));
export const MIGRATIONS = path.join(here, '..', 'migrations');

export const ISSUER_URL = 'https://auth.acme.test';
export const APP_URL = 'https://tools.acme.test';

export async function migrate(db: D1Database) {
	for (const file of fs.readdirSync(MIGRATIONS).filter((f) => f.endsWith('.sql')).sort()) {
		const sql = fs
			.readFileSync(path.join(MIGRATIONS, file), 'utf8')
			.replace(/--.*$/gm, '');
		for (const statement of sql.split(';').map((s) => s.trim()).filter(Boolean)) await db.prepare(statement).run();
	}
}

/** A fresh D1 database (one Miniflare per call; dispose it in afterAll). */
export async function freshDb(): Promise<{ db: D1Database; dispose: () => Promise<void> }> {
	const mf = new Miniflare({ modules: true, script: 'export default { fetch() { return new Response("") } }', d1Databases: ['ISSUER_DB'] });
	const db = (await mf.getD1Database('ISSUER_DB')) as unknown as D1Database;
	await migrate(db);
	return { db, dispose: () => mf.dispose() };
}

export const keyJson = async () => JSON.stringify(await generateSigningKey());

export interface TestIssuer {
	issuer: Issuer;
	mail: SignInMail[];
	clock: { ms: number };
	options: IssuerOptions;
	/** Hand a request to the issuer. */
	fetch(input: string, init?: RequestInit): Promise<Response>;
}

export async function testIssuer(db: D1Database, overrides: Partial<IssuerOptions> = {}): Promise<TestIssuer> {
	const mail: SignInMail[] = [];
	const clock = { ms: Date.now() };
	const options: IssuerOptions = {
		issuerUrl: ISSUER_URL,
		resources: [APP_URL],
		signingKey: await keyJson(),
		db,
		allowedEmailDomains: ['acme.test'],
		mailFrom: 'sign-in@acme.test',
		appName: 'Acme tools',
		sendMail: async (m) => void mail.push(m),
		now: () => clock.ms,
		...overrides,
	};
	const issuer = createIssuer(options);
	return { issuer, mail, clock, options, fetch: (input, init) => issuer.fetch(new Request(input, init)) };
}

/** A browser: keeps cookies per host, follows nothing by itself. */
export class Browser {
	jar = new Map<string, string>();
	constructor(
		private readonly send: (req: Request) => Promise<Response>,
		readonly ip = '203.0.113.7',
	) {}

	async request(url: string, init: RequestInit = {}): Promise<Response> {
		const headers = new Headers(init.headers);
		if (this.jar.size) headers.set('cookie', [...this.jar].map(([k, v]) => `${k}=${v}`).join('; '));
		headers.set('cf-connecting-ip', this.ip);
		const res = await this.send(new Request(new URL(url, ISSUER_URL).toString(), { ...init, headers, redirect: 'manual' }));
		for (const set of (res.headers as unknown as { getSetCookie(): string[] }).getSetCookie()) {
			const [pair, ...attrs] = set.split(';');
			const i = pair.indexOf('=');
			const name = pair.slice(0, i).trim();
			const value = pair.slice(i + 1).trim();
			if (attrs.some((a) => a.trim().toLowerCase() === 'max-age=0') || !value) this.jar.delete(name);
			else this.jar.set(name, value);
		}
		return res;
	}

	get(url: string) {
		return this.request(url);
	}

	post(url: string, form: Record<string, string>) {
		return this.request(url, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(form) });
	}
}

/** The value of a hidden input in an HTML page. */
export function hidden(html: string, name: string): string {
	const m = new RegExp(`name="${name}" value="([^"]*)"`).exec(html);
	if (!m) throw new Error(`no hidden input ${name}`);
	return m[1].replace(/&amp;/g, '&');
}

export async function pkce() {
	const verifier = b64url(crypto.getRandomValues(new Uint8Array(32)));
	const challenge = b64url(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier)));
	return { verifier, challenge };
}

export const REDIRECT = 'https://client.example/callback';

/** Register a client through DCR. */
export async function registerClient(t: Pick<TestIssuer, 'fetch'>, body: Record<string, unknown> = {}) {
	const res = await t.fetch(`${ISSUER_URL}/oauth/register`, {
		method: 'POST',
		headers: { 'Content-Type': 'application/json', 'cf-connecting-ip': '198.51.100.1' },
		body: JSON.stringify({ client_name: 'Test client', redirect_uris: [REDIRECT], ...body }),
	});
	return { status: res.status, body: (await res.json()) as Record<string, any> };
}

export function authorizeUrl(params: Record<string, string>) {
	return `${ISSUER_URL}/oauth/authorize?${new URLSearchParams({ response_type: 'code', code_challenge_method: 'S256', redirect_uri: REDIRECT, resource: APP_URL, state: 'st-1', ...params })}`;
}

/**
 * Sign in by email link in `browser` and land on what /oauth/authorize answers afterwards
 * (consent page or the redirect back to the client).
 */
export async function signIn(t: TestIssuer, browser: Browser, authorize: string, email = 'ada@acme.test'): Promise<Response> {
	const first = await browser.get(authorize);
	if (first.status !== 302 || !first.headers.get('location')!.startsWith('/sign-in')) return first;
	const form = await browser.get(first.headers.get('location')!);
	const html = await form.text();
	const before = t.mail.length;
	const sent = await browser.post('/sign-in', { email, csrf: hidden(html, 'csrf'), request: hidden(html, 'request') });
	if (sent.status !== 200) throw new Error(`sign-in form answered ${sent.status}`);
	const mail = t.mail[before];
	if (!mail) throw new Error('no sign-in mail was sent');
	const verified = await browser.get(mail.link);
	if (verified.status !== 302) return verified;
	return browser.get(verified.headers.get('location')!);
}

/** Press Allow on a consent page. */
export async function allow(browser: Browser, consent: Response) {
	const html = await consent.text();
	return browser.post('/oauth/authorize', { csrf: hidden(html, 'csrf'), request: hidden(html, 'request'), decision: 'allow' });
}

export function codeFrom(res: Response): { code: string; state: string | null; iss: string | null } {
	const loc = new URL(res.headers.get('location')!);
	return { code: loc.searchParams.get('code')!, state: loc.searchParams.get('state'), iss: loc.searchParams.get('iss') };
}

export async function exchange(t: Pick<TestIssuer, 'fetch'>, form: Record<string, string>) {
	const res = await t.fetch(`${ISSUER_URL}/oauth/token`, {
		method: 'POST',
		headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
		body: new URLSearchParams(form),
	});
	return { status: res.status, body: (await res.json()) as Record<string, any>, headers: res.headers };
}

/** Run the whole flow: register, sign in, consent, exchange. */
export async function fullFlow(t: TestIssuer, opts: { email?: string; scope?: string; browser?: Browser } = {}) {
	const { body: client } = await registerClient(t);
	const { verifier, challenge } = await pkce();
	const browser = opts.browser ?? new Browser((r) => t.issuer.fetch(r));
	const consent = await signIn(t, browser, authorizeUrl({ client_id: client.client_id, code_challenge: challenge, scope: opts.scope ?? 'openid email mcp:tools' }), opts.email);
	const back = await allow(browser, consent);
	const { code } = codeFrom(back);
	const tokens = await exchange(t, { grant_type: 'authorization_code', code, code_verifier: verifier, client_id: client.client_id, redirect_uri: REDIRECT, resource: APP_URL });
	return { client, browser, tokens, verifier, code };
}

export function claimsOf(jwt: string): Record<string, any> {
	const part = jwt.split('.')[1];
	return JSON.parse(atob(part.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (part.length % 4)) % 4)));
}
