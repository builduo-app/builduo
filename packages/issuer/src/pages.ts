/**
 * The pages a person sees: plain server-rendered HTML, one inline stylesheet, no scripts. Every
 * value from a request, a client registration or a metadata document goes through `esc`.
 *
 * Each page is a function from a view to a full HTML document (`IssuerPages`); the `pages` option
 * replaces any of them. Status codes and security headers stay with the issuer (`respond`).
 */
export function esc(value: unknown): string {
	return String(value ?? '')
		.replace(/&/g, '&amp;')
		.replace(/</g, '&lt;')
		.replace(/>/g, '&gt;')
		.replace(/"/g, '&quot;')
		.replace(/'/g, '&#39;');
}

/** The default pages' stylesheet. */
export const STYLE = `
:root{color-scheme:light dark;--fg:#1a1a1a;--muted:#5c5c5c;--bg:#f6f6f4;--card:#fff;--line:#deded9;--accent:#1f5eff;--warn-bg:#fff4e0;--warn-fg:#7a4a00}
@media (prefers-color-scheme:dark){:root{--fg:#ececec;--muted:#a8a8a8;--bg:#161616;--card:#212121;--line:#353535;--accent:#7ea2ff;--warn-bg:#3a2c12;--warn-fg:#f3c77a}}
*{box-sizing:border-box}body{margin:0;font:16px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif;background:var(--bg);color:var(--fg)}
main{max-width:28rem;margin:8vh auto;padding:0 16px}
.card{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:28px}
h1{font-size:1.3rem;margin:0 0 .4rem}p{margin:.6rem 0}.muted{color:var(--muted);font-size:.92rem}
label{display:block;font-weight:600;margin:1rem 0 .3rem}
input[type=email],input[type=password]{width:100%;padding:.65rem .75rem;border:1px solid var(--line);border-radius:8px;font:inherit;background:var(--bg);color:var(--fg)}
button{font:inherit;font-weight:600;padding:.65rem 1rem;border-radius:8px;border:1px solid var(--accent);background:var(--accent);color:#fff;cursor:pointer}
button.secondary{background:transparent;color:var(--fg);border-color:var(--line)}
.row{display:flex;gap:.6rem;margin-top:1.2rem;flex-wrap:wrap}
button.google{display:flex;align-items:center;justify-content:center;gap:.6rem;width:100%;background:#fff;color:#1f1f1f;border-color:#747775}
.or{display:flex;align-items:center;gap:.8rem;margin:1.2rem 0;color:var(--muted);font-size:.92rem}.or::before,.or::after{content:"";flex:1;border-top:1px solid var(--line)}
ul{padding-left:1.2rem;margin:.4rem 0}
.warn{background:var(--warn-bg);color:var(--warn-fg);border-radius:8px;padding:.7rem .85rem;margin:1rem 0;font-weight:600}
.error{color:#c0262d;font-weight:600}
dl{display:grid;grid-template-columns:auto 1fr;gap:.25rem .9rem;margin:1rem 0}dt{color:var(--muted)}dd{margin:0;overflow-wrap:anywhere}
a{color:var(--accent)}
`;

/** The default document: `title` is escaped here, `body` must already be safe HTML. */
export function layout(title: string, body: string): string {
	return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="referrer" content="no-referrer"><title>${esc(title)}</title><style>${STYLE}</style></head><body><main><div class="card">${body}</div></main></body></html>`;
}

const DEFAULT_CSP = "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'";

/** The policy sent with every page: the default, or `csp` with `frame-ancestors 'none'` always added. */
export function cspHeader(csp?: string): string {
	return csp ? `${csp.trim().replace(/;\s*$/, '')}; frame-ancestors 'none'` : DEFAULT_CSP;
}

/** A page as a response, with the headers no page can change. */
export function respond(html: string, status = 200, headers: HeadersInit = {}, csp = DEFAULT_CSP): Response {
	const h = new Headers(headers);
	h.set('Content-Type', 'text/html; charset=utf-8');
	h.set('Cache-Control', 'no-store');
	h.set('X-Frame-Options', 'DENY');
	h.set('Content-Security-Policy', csp);
	return new Response(html, { status, headers: h });
}

/** A message or error page ("This link has expired", "Signed out", …). */
export interface MessageView {
	appName: string;
	title: string;
	message: string;
}

/**
 * The sign-in form. It must POST to `/sign-in` with fields `csrf` (= `csrf`), `request`
 * (= `requestId`, only when it is set) and `email`. `error` is set when the address was invalid.
 * With `google`, also offer a form that POSTs `csrf` and `request` to `/sign-in/google`.
 */
export interface SignInView {
	appName: string;
	requestId: string | null;
	csrf: string;
	email?: string;
	error?: string;
	google?: boolean;
}

/**
 * Shown when the demo account's address was typed. It must POST to `/sign-in/password` with fields
 * `csrf`, `request` (= `requestId`, only when it is set) and `password`.
 */
export interface PasswordView {
	appName: string;
	email: string;
	requestId: string | null;
	csrf: string;
	error?: string;
}

/** Shown after the sign-in form, whether or not the address may sign in: say nothing either way. */
export interface CheckInboxView {
	appName: string;
	email: string;
}

/** The sign-in email. `link` signs in once, for 15 minutes, in the browser that asked. */
export interface MailView {
	appName: string;
	link: string;
}

/**
 * Everything a person sees. Each page returns a full HTML document; escape every view value with
 * `esc` (they come from requests and client registrations). The issuer sets the status code and
 * the security headers.
 */
export interface IssuerPages {
	signIn(v: SignInView): string;
	password(v: PasswordView): string;
	checkInbox(v: CheckInboxView): string;
	consent(v: ConsentView): string;
	message(v: MessageView): string;
	mail(v: MailView): { subject: string; text: string; html: string };
}

function messagePage({ appName, title, message }: MessageView) {
	return layout(`${title} · ${appName}`, `<h1>${esc(title)}</h1><p>${esc(message)}</p>`);
}

const GOOGLE_LOGO =
	'<svg width="18" height="18" viewBox="0 0 48 48" aria-hidden="true"><path fill="#EA4335" d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z"/><path fill="#4285F4" d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z"/><path fill="#FBBC05" d="M10.53 28.59c-.48-1.45-.76-2.99-.76-4.59s.27-3.14.76-4.59l-7.98-6.19C.92 16.46 0 20.12 0 24s.92 7.54 2.56 10.78l7.97-6.19z"/><path fill="#34A853" d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.15 1.45-4.92 2.3-8.16 2.3-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48z"/></svg>';

function signInPage(o: SignInView) {
	const fields = `<input type="hidden" name="csrf" value="${esc(o.csrf)}">
${o.requestId ? `<input type="hidden" name="request" value="${esc(o.requestId)}">` : ''}`;
	return layout(
		`Sign in · ${o.appName}`,
		`<h1>Sign in to ${esc(o.appName)}</h1>
${
	o.google
		? `<form method="post" action="/sign-in/google">
${fields}
<div class="row"><button class="google" type="submit">${GOOGLE_LOGO}Sign in with Google</button></div>
</form>
<p class="or">or</p>`
		: ''
}
<p class="muted">We'll email you a link. Open it in this browser to finish signing in.</p>
<form method="post" action="/sign-in">
${fields}
<label for="email">Email address</label>
<input id="email" name="email" type="email" autocomplete="email" required value="${esc(o.email ?? '')}">
${o.error ? `<p class="error">${esc(o.error)}</p>` : ''}
<div class="row"><button type="submit">Email me a link</button></div>
</form>`,
	);
}

function passwordPage(v: PasswordView) {
	return layout(
		`Sign in · ${v.appName}`,
		`<h1>Sign in to ${esc(v.appName)}</h1>
<p class="muted">This is the demo account. It signs in with a password.</p>
<form method="post" action="/sign-in/password">
<input type="hidden" name="csrf" value="${esc(v.csrf)}">
${v.requestId ? `<input type="hidden" name="request" value="${esc(v.requestId)}">` : ''}
<label for="email">Email address</label>
<input id="email" type="email" autocomplete="username" readonly value="${esc(v.email)}">
<label for="password">Password</label>
<input id="password" name="password" type="password" autocomplete="current-password" required autofocus>
${v.error ? `<p class="error">${esc(v.error)}</p>` : ''}
<div class="row"><button type="submit">Sign in</button></div>
</form>`,
	);
}

function checkInboxPage({ appName, email }: CheckInboxView) {
	return layout(
		`Check your inbox · ${appName}`,
		`<h1>Check your inbox</h1>
<p>If <strong>${esc(email)}</strong> may sign in to ${esc(appName)}, we've sent it a sign-in link. It works for 15 minutes, once, and only in this browser.</p>
<p class="muted">Nothing arrived? Check your spam folder, or ask whoever runs ${esc(appName)} whether your address has access.</p>`,
	);
}

const SCOPE_WORDS: Record<string, string> = {
	'mcp:tools': "Use this app's tools on your behalf",
	openid: 'Know who you are',
	email: 'See your email address',
	offline_access: 'Stay signed in without asking you again',
};

export function describeScope(scope: string): string {
	return SCOPE_WORDS[scope] ?? `Permission: ${scope}`;
}

/**
 * The consent screen. It must POST to `/oauth/authorize` with fields `csrf`, `request`
 * (= `requestId`) and `decision` (`allow` or `deny`). A `dcr` client named itself: say it is unverified.
 */
export interface ConsentView {
	appName: string;
	clientName: string | null;
	clientKind: 'dcr' | 'cimd';
	clientId: string;
	redirectHost: string;
	resource: string;
	scopes: string[];
	email: string;
	requestId: string;
	csrf: string;
}

function consentPage(v: ConsentView) {
	const name = v.clientName || 'An unnamed application';
	const identity =
		v.clientKind === 'dcr'
			? `<p class="warn">Unverified application. It registered itself automatically, so its name can't be confirmed. Only continue if you just tried to connect it yourself.</p>`
			: `<p class="muted">Identified by its metadata document at <strong>${esc(new URL(v.clientId).host)}</strong>.</p>`;
	return layout(
		`Allow access · ${v.appName}`,
		`<h1>${esc(name)} wants to use ${esc(v.appName)}</h1>
${identity}
<dl><dt>App</dt><dd>${esc(v.resource)}</dd><dt>Returns to</dt><dd>${esc(v.redirectHost)}</dd><dt>Signed in as</dt><dd>${esc(v.email)}</dd></dl>
<p>It will be able to:</p>
<ul>${v.scopes.map((s) => `<li>${esc(describeScope(s))}</li>`).join('')}</ul>
<form method="post" action="/oauth/authorize">
<input type="hidden" name="csrf" value="${esc(v.csrf)}">
<input type="hidden" name="request" value="${esc(v.requestId)}">
<div class="row"><button type="submit" name="decision" value="allow">Allow</button><button class="secondary" type="submit" name="decision" value="deny">Deny</button></div>
</form>
<p class="muted">Not you? <a href="/sign-out">Sign out</a></p>`,
	);
}

function mailFor({ appName, link }: MailView) {
	return {
		subject: `Sign in to ${appName}`,
		text: `Open this link in the browser where you asked to sign in to ${appName}:\n\n${link}\n\nIt works once, for 15 minutes. If you didn't ask for it, ignore this email.`,
		html: `<p>Open this link in the browser where you asked to sign in to ${esc(appName)}:</p><p><a href="${esc(link)}">Sign in to ${esc(appName)}</a></p><p>It works once, for 15 minutes. If you didn't ask for it, ignore this email.</p>`,
	};
}

/** The built-in pages: replace any of them with the `pages` option, or wrap one. */
export const defaultPages: IssuerPages = {
	signIn: signInPage,
	password: passwordPage,
	checkInbox: checkInboxPage,
	consent: consentPage,
	message: messagePage,
	mail: mailFor,
};
