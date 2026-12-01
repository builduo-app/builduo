/**
 * The pages a person sees: plain server-rendered HTML, one inline stylesheet, no scripts. Every
 * value from a request, a client registration or a metadata document goes through `esc`.
 */
export function esc(value: unknown): string {
	return String(value ?? '')
		.replace(/&/g, '&amp;')
		.replace(/</g, '&lt;')
		.replace(/>/g, '&gt;')
		.replace(/"/g, '&quot;')
		.replace(/'/g, '&#39;');
}

const STYLE = `
:root{color-scheme:light dark;--fg:#1a1a1a;--muted:#5c5c5c;--bg:#f6f6f4;--card:#fff;--line:#deded9;--accent:#1f5eff;--warn-bg:#fff4e0;--warn-fg:#7a4a00}
@media (prefers-color-scheme:dark){:root{--fg:#ececec;--muted:#a8a8a8;--bg:#161616;--card:#212121;--line:#353535;--accent:#7ea2ff;--warn-bg:#3a2c12;--warn-fg:#f3c77a}}
*{box-sizing:border-box}body{margin:0;font:16px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif;background:var(--bg);color:var(--fg)}
main{max-width:28rem;margin:8vh auto;padding:0 16px}
.card{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:28px}
h1{font-size:1.3rem;margin:0 0 .4rem}p{margin:.6rem 0}.muted{color:var(--muted);font-size:.92rem}
label{display:block;font-weight:600;margin:1rem 0 .3rem}
input[type=email]{width:100%;padding:.65rem .75rem;border:1px solid var(--line);border-radius:8px;font:inherit;background:var(--bg);color:var(--fg)}
button{font:inherit;font-weight:600;padding:.65rem 1rem;border-radius:8px;border:1px solid var(--accent);background:var(--accent);color:#fff;cursor:pointer}
button.secondary{background:transparent;color:var(--fg);border-color:var(--line)}
.row{display:flex;gap:.6rem;margin-top:1.2rem;flex-wrap:wrap}
ul{padding-left:1.2rem;margin:.4rem 0}
.warn{background:var(--warn-bg);color:var(--warn-fg);border-radius:8px;padding:.7rem .85rem;margin:1rem 0;font-weight:600}
.error{color:#c0262d;font-weight:600}
dl{display:grid;grid-template-columns:auto 1fr;gap:.25rem .9rem;margin:1rem 0}dt{color:var(--muted)}dd{margin:0;overflow-wrap:anywhere}
a{color:var(--accent)}
`;

export function page(title: string, body: string, status = 200, headers: HeadersInit = {}): Response {
	const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="referrer" content="no-referrer"><title>${esc(title)}</title><style>${STYLE}</style></head><body><main><div class="card">${body}</div></main></body></html>`;
	const h = new Headers(headers);
	h.set('Content-Type', 'text/html; charset=utf-8');
	h.set('Cache-Control', 'no-store');
	h.set('X-Frame-Options', 'DENY');
	h.set('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'");
	return new Response(html, { status, headers: h });
}

export function messagePage(appName: string, title: string, message: string, status = 200, headers?: HeadersInit) {
	return page(`${title} · ${appName}`, `<h1>${esc(title)}</h1><p>${esc(message)}</p>`, status, headers);
}

export function signInPage(o: { appName: string; requestId: string | null; csrf: string; email?: string; error?: string }, headers?: HeadersInit) {
	return page(
		`Sign in · ${o.appName}`,
		`<h1>Sign in to ${esc(o.appName)}</h1>
<p class="muted">We'll email you a link. Open it in this browser to finish signing in.</p>
<form method="post" action="/sign-in">
<input type="hidden" name="csrf" value="${esc(o.csrf)}">
${o.requestId ? `<input type="hidden" name="request" value="${esc(o.requestId)}">` : ''}
<label for="email">Email address</label>
<input id="email" name="email" type="email" autocomplete="email" required value="${esc(o.email ?? '')}">
${o.error ? `<p class="error">${esc(o.error)}</p>` : ''}
<div class="row"><button type="submit">Email me a link</button></div>
</form>`,
		o.error ? 400 : 200,
		headers,
	);
}

export function checkInboxPage(appName: string, email: string) {
	return page(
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

export function consentPage(v: ConsentView) {
	const name = v.clientName || 'An unnamed application';
	const identity =
		v.clientKind === 'dcr'
			? `<p class="warn">Unverified application. It registered itself automatically, so its name can't be confirmed. Only continue if you just tried to connect it yourself.</p>`
			: `<p class="muted">Identified by its metadata document at <strong>${esc(new URL(v.clientId).host)}</strong>.</p>`;
	return page(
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

export function mailFor(appName: string, link: string) {
	return {
		subject: `Sign in to ${appName}`,
		text: `Open this link in the browser where you asked to sign in to ${appName}:\n\n${link}\n\nIt works once, for 15 minutes. If you didn't ask for it, ignore this email.`,
		html: `<p>Open this link in the browser where you asked to sign in to ${esc(appName)}:</p><p><a href="${esc(link)}">Sign in to ${esc(appName)}</a></p><p>It works once, for 15 minutes. If you didn't ask for it, ignore this email.</p>`,
	};
}
