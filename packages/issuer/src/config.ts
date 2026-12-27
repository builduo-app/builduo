/**
 * The issuer's settings: `IssuerOptions` for `createIssuer()`, and how the ready-to-deploy worker
 * reads them from env vars. A setting that would make the issuer unsafe stops it from starting.
 */
import type { MetadataFetch } from './clients.js';
import type { GoogleFetch, GoogleOptions } from './google.js';
import type { IssuerPages } from './pages.js';
import { isLoopbackHost, list, trimSlash } from './util.js';

export interface SignInMail {
	to: string;
	from: string;
	subject: string;
	text: string;
	html: string;
	/** The sign-in link itself, for hooks that format their own message. */
	link: string;
}

export interface IssuerOptions {
	/** The issuer's public URL, exactly as tokens carry it in `iss` (no trailing slash). */
	issuerUrl: string;
	/** The app URLs tokens may be issued for (RFC 8707 resources; each becomes a token's `aud`). */
	resources: string[];
	/** Private ES256 JWK (JSON), and optionally the previous one, published for verification only. */
	signingKey: string;
	previousSigningKey?: string;
	db: D1Database;
	allowedEmails?: string[];
	allowedEmailDomains?: string[];
	/** Let any email address sign in. Required when no allowlist is set. */
	openSignUp?: boolean;
	/** Scopes beyond `openid email offline_access mcp:tools`. */
	scopes?: string[];
	/** Browser origins allowed to call /oauth/token and /oauth/revoke. */
	corsOrigins?: string[];
	/** Shown on the sign-in and consent pages; defaults to the first resource's host. */
	appName?: string;
	/** Sender address for sign-in links. */
	mailFrom?: string;
	/** Seconds; defaults one hour and 30 days. */
	accessTokenTtl?: number;
	refreshTokenTtl?: number;
	/** Deliver a sign-in link. Use one of this, a `MAIL` binding (worker) or `devLogLinks`. */
	sendMail?(mail: SignInMail): Promise<void>;
	/** Write links to the log instead of sending them (loopback issuer URLs only). */
	devLogLinks?: boolean;
	/** Also offer "Sign in with Google", beside the email link. The allowlist applies to both. */
	google?: GoogleOptions;
	/**
	 * One account that signs in with a password, for app directory reviewers who can't receive an
	 * email. Typing its address in the sign-in form asks for the password instead of sending a link.
	 */
	demoAccount?: { email: string; password: string };
	/**
	 * Replace any page or the sign-in email with your own full HTML document. Escape every view
	 * value with `esc`, and keep each form's action and field names (see the view types).
	 */
	pages?: Partial<IssuerPages>;
	/**
	 * Content-Security-Policy for the pages, replacing the default (`default-src 'none';
	 * style-src 'unsafe-inline'; base-uri 'none'`). `frame-ancestors 'none'` is always added.
	 */
	csp?: string;
	/** Fetch Client ID Metadata Documents (tests replace it). */
	fetchClientMetadata?: MetadataFetch;
	/** Reach Google's token endpoint (tests replace it). */
	googleFetch?: GoogleFetch;
	/** The clock, in milliseconds (tests move it). */
	now?: () => number;
}

/** Cloudflare Email Sending binding (`send_email` in wrangler config). */
export interface MailBinding {
	send(message: { to: string; from: string; subject: string; text: string; html: string }): Promise<unknown>;
}

export interface IssuerEnv {
	ISSUER_URL?: string;
	ISSUER_SIGNING_KEY?: string;
	ISSUER_SIGNING_KEY_PREVIOUS?: string;
	RESOURCES?: string;
	ALLOWED_EMAILS?: string;
	ALLOWED_EMAIL_DOMAINS?: string;
	OPEN_SIGN_UP?: string;
	SCOPES?: string;
	CORS_ORIGINS?: string;
	APP_NAME?: string;
	MAIL_FROM?: string;
	ACCESS_TOKEN_TTL?: string;
	REFRESH_TOKEN_TTL?: string;
	DEV_LOG_LINKS?: string;
	GOOGLE_CLIENT_ID?: string;
	GOOGLE_CLIENT_SECRET?: string;
	DEMO_EMAIL?: string;
	DEMO_PASSWORD?: string;
	ISSUER_DB?: D1Database;
	MAIL?: MailBinding;
}

export const BASE_SCOPES = ['openid', 'email', 'offline_access', 'mcp:tools'];

/** `true`-ish env flags. */
const flag = (value: string | undefined) => value?.trim().toLowerCase() === 'true';

function urlProblem(name: string, value: string): string | null {
	let u: URL;
	try {
		u = new URL(value);
	} catch {
		return `${name} "${value}" is not a URL`;
	}
	if (u.protocol !== 'https:' && !(u.protocol === 'http:' && isLoopbackHost(u.hostname))) return `${name} must use https (http only for localhost)`;
	if (u.search || u.hash) return `${name} must not have a query or fragment`;
	if (value !== trimSlash(value)) return `${name} must not end with a slash`;
	return null;
}

const MIN_DEMO_PASSWORD = 20;

const KEYGEN_HINT = 'generate one with `npx builduo issuer keygen` and set it with `wrangler secret put ISSUER_SIGNING_KEY`';

/** What makes these options unsafe or incomplete, or null. */
export function optionsProblem(o: IssuerOptions): string | null {
	if (!o.issuerUrl) return 'ISSUER_URL is not set';
	const bad = urlProblem('ISSUER_URL', o.issuerUrl);
	if (bad) return bad;
	if (!o.signingKey) return `ISSUER_SIGNING_KEY is not set: ${KEYGEN_HINT}`;
	if (!o.resources.length) return 'RESOURCES is not set: list the app URLs tokens may be issued for';
	for (const r of o.resources) {
		const problem = urlProblem('RESOURCES', r);
		if (problem) return problem;
	}
	if (!o.allowedEmails?.length && !o.allowedEmailDomains?.length && !o.openSignUp) {
		return 'Nobody may sign in: set ALLOWED_EMAILS or ALLOWED_EMAIL_DOMAINS, or OPEN_SIGN_UP=true to let any email address sign in';
	}
	if (o.devLogLinks && !isLoopbackHost(new URL(o.issuerUrl).hostname)) {
		return 'DEV_LOG_LINKS is only allowed when ISSUER_URL is a localhost address: anyone who can read the logs could sign in';
	}
	if (!o.sendMail && !o.devLogLinks) return 'No way to send sign-in links: add a MAIL (send_email) binding, or use the sendMail hook';
	if (o.sendMail && !o.devLogLinks && !o.mailFrom) return 'MAIL_FROM is not set: the sender address for sign-in links';
	if (o.google && !(o.google.clientId && o.google.clientSecret)) return 'Google sign-in needs both GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET';
	if (o.demoAccount) {
		if (!(o.demoAccount.email && o.demoAccount.password)) return 'The demo account needs both DEMO_EMAIL and DEMO_PASSWORD';
		if (o.demoAccount.password.length < MIN_DEMO_PASSWORD) return `DEMO_PASSWORD must be at least ${MIN_DEMO_PASSWORD} characters: generate one, it is the account's only protection`;
	}
	// Browsers keep the first of a repeated directive, so one in `csp` would beat the forced 'none'
	if (o.csp !== undefined && /frame-ancestors/i.test(o.csp)) return "csp must not set frame-ancestors: the issuer always sends frame-ancestors 'none'";
	for (const [name, ttl] of [['ACCESS_TOKEN_TTL', o.accessTokenTtl], ['REFRESH_TOKEN_TTL', o.refreshTokenTtl]] as const) {
		if (ttl !== undefined && (!Number.isInteger(ttl) || ttl <= 0)) return `${name} must be a positive number of seconds`;
	}
	return null;
}

export function optionsFromEnv(env: IssuerEnv, hooks: Partial<IssuerOptions> = {}): IssuerOptions {
	const mail = env.MAIL;
	const google = { clientId: env.GOOGLE_CLIENT_ID?.trim() ?? '', clientSecret: env.GOOGLE_CLIENT_SECRET?.trim() ?? '' };
	const demo = { email: env.DEMO_EMAIL?.trim().toLowerCase() ?? '', password: env.DEMO_PASSWORD?.trim() ?? '' };
	const ttl = (v: string | undefined) => (v?.trim() ? Number(v) : undefined);
	return {
		issuerUrl: env.ISSUER_URL?.trim() ?? '',
		resources: list(env.RESOURCES),
		signingKey: env.ISSUER_SIGNING_KEY ?? '',
		previousSigningKey: env.ISSUER_SIGNING_KEY_PREVIOUS,
		db: env.ISSUER_DB!,
		allowedEmails: list(env.ALLOWED_EMAILS).map((e) => e.toLowerCase()),
		allowedEmailDomains: list(env.ALLOWED_EMAIL_DOMAINS).map((d) => d.toLowerCase().replace(/^@/, '')),
		openSignUp: flag(env.OPEN_SIGN_UP),
		scopes: (env.SCOPES ?? '').split(/[\s,]+/).filter(Boolean),
		corsOrigins: list(env.CORS_ORIGINS).map(trimSlash),
		appName: env.APP_NAME?.trim() || undefined,
		mailFrom: env.MAIL_FROM?.trim() || undefined,
		accessTokenTtl: ttl(env.ACCESS_TOKEN_TTL),
		refreshTokenTtl: ttl(env.REFRESH_TOKEN_TTL),
		devLogLinks: flag(env.DEV_LOG_LINKS),
		google: google.clientId || google.clientSecret ? google : undefined,
		demoAccount: demo.email || demo.password ? demo : undefined,
		sendMail: mail ? async (m) => void (await mail.send({ to: m.to, from: m.from, subject: m.subject, text: m.text, html: m.html })) : undefined,
		...hooks,
	};
}

/** What's missing from the worker's env, or null. */
export function configProblem(env: IssuerEnv, hooks: Partial<IssuerOptions> = {}): string | null {
	if (!env.ISSUER_DB && !hooks.db) return 'ISSUER_DB (a D1 binding) is not set';
	return optionsProblem(optionsFromEnv(env, hooks));
}
