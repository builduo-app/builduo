/**
 * The standalone gateway worker: one MCP server behind any OpenID Connect provider.
 *
 *   MCP client ──OAuth──▶ your OIDC provider (Auth0, Okta, Keycloak, Entra ID, @buildee/issuer, …)
 *        │
 *        └──Bearer──▶ this worker ──signed X-Builduo-User-* headers──▶ your Buildee app
 *
 * Configure with env vars (wrangler.jsonc "vars", secrets for the secret):
 *
 *   OIDC_ISSUER             required. The provider's issuer URL, exactly as in its tokens.
 *   OIDC_JWKS_URL           optional. Found through the issuer's discovery document when unset.
 *   OIDC_AUDIENCE           optional. The `aud` tokens must carry; defaults to PUBLIC_URL.
 *   OIDC_REQUIRED_SCOPE     optional. A scope every token must carry (e.g. `mcp:tools`).
 *   PUBLIC_URL              optional. The app's URL as clients see it; defaults to the request origin.
 *   MCP_PATH                optional. Defaults to `/mcp`.
 *   TENANT                  optional. The data scope the app sees; defaults to `default`.
 *   ALLOWED_EMAILS          optional. Comma-separated; with the two below, who may call. Empty: anyone
 *   ALLOWED_EMAIL_DOMAINS   optional.  the provider signs in. Emails count only when the token
 *   ALLOWED_SUBJECTS        optional.  doesn't say `email_verified: false`.
 *   TOOL_SCOPES             optional. JSON: the scopes each tool needs, e.g. {"approve_invoice":["invoices:write"]}
 *                           (what `tool({ scopes })` declares). Calls outside the token's scopes get 403
 *                           insufficient_scope; tools/list hides them. Tools not listed need no scope.
 *   LOG_TOOL_CALLS          optional. `true` logs one JSON line per tool call and API call (no inputs or outputs).
 *   API_PATH                optional. Where the app's HTTP routes live (D39); defaults to `/api`. They
 *                           are guarded like MCP_PATH; the route table comes from the app's /openapi.json.
 *   CORS_ORIGINS            optional. Comma-separated browser origins allowed to call the API
 *                           (`https://app.example.com`, or `http://localhost:*` for development).
 *   BUILDUO_GATEWAY_SECRET  secret, required. Shared with the app, which verifies the signature.
 *                           (The header contract keeps its original X-Builduo-* names.)
 *   APP                     service binding to the app's worker, or
 *   UPSTREAM_URL            the app's URL when it runs elsewhere (e.g. @buildee/node).
 */
import { AppUnavailableError, createGateway, json, type GatewayApp, type GatewayApiRoute } from './core.js';
import { DEV_ORIGIN, routesFromOpenApi } from './api.js';
import { JwksUnavailableError, type AccessClaims, type JwkSet } from './jwks.js';
import { toolCallOutcomes } from './logging.js';
import type { ToolScopeMap } from './scopes.js';

export interface GatewayEnv {
	OIDC_ISSUER?: string;
	OIDC_JWKS_URL?: string;
	OIDC_AUDIENCE?: string;
	OIDC_REQUIRED_SCOPE?: string;
	PUBLIC_URL?: string;
	MCP_PATH?: string;
	TENANT?: string;
	ALLOWED_EMAILS?: string;
	ALLOWED_EMAIL_DOMAINS?: string;
	ALLOWED_SUBJECTS?: string;
	TOOL_SCOPES?: string;
	LOG_TOOL_CALLS?: string;
	API_PATH?: string;
	CORS_ORIGINS?: string;
	BUILDUO_GATEWAY_SECRET?: string;
	APP?: { fetch(request: Request): Promise<Response> };
	UPSTREAM_URL?: string;
}

const list = (value: string | undefined) =>
	(value ?? '')
		.split(',')
		.map((v) => v.trim().toLowerCase())
		.filter(Boolean);

const trimSlash = (url: string) => url.replace(/\/+$/, '');

/** Whether the access lists admit this caller; no lists means anyone with a valid token. */
export function allowedBy(env: GatewayEnv, claims: AccessClaims): boolean {
	const emails = list(env.ALLOWED_EMAILS);
	const domains = list(env.ALLOWED_EMAIL_DOMAINS).map((d) => d.replace(/^@/, ''));
	const subjects = list(env.ALLOWED_SUBJECTS);
	if (!emails.length && !domains.length && !subjects.length) return true;
	if (subjects.includes(claims.sub.toLowerCase())) return true;
	const email = typeof claims.email === 'string' && claims.email_verified !== false ? claims.email.toLowerCase() : '';
	if (!email) return false;
	return emails.includes(email) || domains.includes(email.slice(email.lastIndexOf('@') + 1));
}

const discovered = new Map<string, { at: number; jwksUrl: string }>();
const DISCOVERY_TTL_MS = 60 * 60_000;

/** The provider's JWKS URL from its OpenID discovery document (cached for an hour). */
export async function discoverJwksUrl(issuer: string, now = Date.now()): Promise<string> {
	const hit = discovered.get(issuer);
	if (hit && now - hit.at < DISCOVERY_TTL_MS) return hit.jwksUrl;
	let doc: { issuer?: string; jwks_uri?: string };
	try {
		const res = await fetch(`${trimSlash(issuer)}/.well-known/openid-configuration`, { headers: { Accept: 'application/json' } });
		if (!res.ok) throw new Error(`discovery returned ${res.status}`);
		doc = (await res.json()) as typeof doc;
	} catch (err) {
		if (hit) return hit.jwksUrl;
		throw new JwksUnavailableError(`OpenID discovery failed: ${(err as Error).message}`);
	}
	if (doc.issuer !== issuer || typeof doc.jwks_uri !== 'string') {
		throw new JwksUnavailableError("the provider's discovery document doesn't match OIDC_ISSUER");
	}
	discovered.set(issuer, { at: now, jwksUrl: doc.jwks_uri });
	return doc.jwks_uri;
}

export function clearDiscoveryCache() {
	discovered.clear();
}

export type ToolScopesSetting = { ok: true; map: ToolScopeMap | null } | { ok: false; error: string };

/** TOOL_SCOPES read: no setting (null map), a map, or why it isn't one. */
export function parseToolScopes(value: string | undefined): ToolScopesSetting {
	if (!value?.trim()) return { ok: true, map: null };
	let parsed: unknown;
	try {
		parsed = JSON.parse(value);
	} catch {
		return { ok: false, error: 'TOOL_SCOPES is not valid JSON' };
	}
	if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
		return { ok: false, error: 'TOOL_SCOPES must be an object of tool name to scopes' };
	}
	const map: ToolScopeMap = Object.create(null);
	for (const [tool, scopes] of Object.entries(parsed)) {
		if (!Array.isArray(scopes) || !scopes.every((x) => typeof x === 'string' && x.length > 0)) {
			return { ok: false, error: 'TOOL_SCOPES values must be lists of scope names' };
		}
		map[tool] = scopes;
	}
	return { ok: true, map };
}

/** CORS_ORIGINS as a list (exact origins, case kept; the dev entry as is). */
export function corsOrigins(env: GatewayEnv): string[] {
	return (env.CORS_ORIGINS ?? '')
		.split(',')
		.map((v) => v.trim().replace(/\/+$/, ''))
		.filter(Boolean);
}

function originProblem(origin: string): boolean {
	if (origin === DEV_ORIGIN) return false;
	try {
		const url = new URL(origin);
		return (url.protocol !== 'https:' && url.protocol !== 'http:') || url.origin !== origin;
	} catch {
		return true;
	}
}

/** What's missing from the configuration, or null when it's complete. */
export function configProblem(env: GatewayEnv): string | null {
	const scopes = parseToolScopes(env.TOOL_SCOPES);
	if (!scopes.ok) return scopes.error;
	const bad = corsOrigins(env).find(originProblem);
	if (bad) return `CORS_ORIGINS has "${bad}": use exact origins like https://app.example.com (no paths, no wildcards except ${DEV_ORIGIN})`;
	if (env.API_PATH && (!env.API_PATH.startsWith('/') || env.API_PATH.length < 2)) return 'API_PATH must start with / (e.g. /api)';
	if (!env.OIDC_ISSUER) return 'OIDC_ISSUER is not set';
	if (!env.BUILDUO_GATEWAY_SECRET || env.BUILDUO_GATEWAY_SECRET.length < 32) return 'BUILDUO_GATEWAY_SECRET is missing or shorter than 32 characters';
	if (!env.APP && !env.UPSTREAM_URL) return 'set an APP service binding or UPSTREAM_URL';
	return null;
}

function upstream(env: GatewayEnv) {
	return (request: Request): Promise<Response> => {
		if (env.APP) return env.APP.fetch(request);
		const from = new URL(request.url);
		const to = new URL(`${from.pathname}${from.search}`, trimSlash(env.UPSTREAM_URL!) + '/');
		return fetch(new Request(to, request));
	};
}

const ROUTES_TTL_MS = 60_000;
const routeTables = new Map<string, { at: number; routes: GatewayApiRoute[] }>();

export function clearRouteCache() {
	routeTables.clear();
}

/**
 * The app's route table, from its /openapi.json (cached per isolate for a minute). A tool's own
 * TOOL_SCOPES apply to its route too, as they do to the tool. Throws AppUnavailableError (503)
 * when the document can't be read: the API is never opened without its table.
 */
async function routesOf(env: GatewayEnv, appUrl: string, apiPath: string, map: ToolScopeMap | null, now = Date.now()): Promise<GatewayApiRoute[]> {
	const hit = routeTables.get(appUrl);
	if (hit && now - hit.at < ROUTES_TTL_MS) return hit.routes;
	let doc: unknown;
	try {
		const res = await upstream(env)(new Request(`${appUrl}/openapi.json`, { headers: { Accept: 'application/json' } }));
		if (!res.ok) throw new Error(`/openapi.json returned ${res.status}`);
		doc = await res.json();
	} catch (err) {
		if (hit) return hit.routes;
		throw new AppUnavailableError(`the app's route table can't be read: ${(err as Error).message}`);
	}
	const routes = routesFromOpenApi(doc, apiPath).map((r) =>
		r.tool && map?.[r.tool] ? { ...r, scopes: [...new Set([...r.scopes, ...map[r.tool]])] } : r,
	);
	routeTables.set(appUrl, { at: now, routes });
	return routes;
}

/** Code-level settings for a gateway worker, beyond its env vars. */
export interface GatewayWorkerOptions {
	/**
	 * The provider's keys from the env, instead of discovery or OIDC_JWKS_URL: for a provider in
	 * the same worker (`publicJwks` from @buildee/issuer/worker), so nothing is fetched.
	 */
	jwks?(env: GatewayEnv): JwkSet | Promise<JwkSet>;
}

export function gatewayFor(env: GatewayEnv, workerOptions: GatewayWorkerOptions = {}) {
	const issuer = env.OIDC_ISSUER!;
	const keys = workerOptions.jwks;
	const toolScopes = parseToolScopes(env.TOOL_SCOPES);
	const apiPath = env.API_PATH || '/api';
	return createGateway<GatewayApp>({
		toolScopes: () => (toolScopes.ok ? toolScopes.map : null),
		issuer,
		...(keys ? { jwks: () => keys(env) } : { jwksUrl: env.OIDC_JWKS_URL || (() => discoverJwksUrl(issuer)) }),
		audience: (app) => env.OIDC_AUDIENCE || app.appUrl,
		scope: env.OIDC_REQUIRED_SCOPE || undefined,
		apiPath,
		async resolveApp(url) {
			const appUrl = trimSlash(env.PUBLIC_URL || url.origin);
			const onApi = url.pathname === apiPath || url.pathname.startsWith(`${apiPath}/`);
			return {
				appUrl,
				mcpPath: env.MCP_PATH || '/mcp',
				secrets: [env.BUILDUO_GATEWAY_SECRET!],
				tenant: env.TENANT || 'default',
				forward: upstream(env),
				// Only API requests need the route table
				...(onApi
					? { api: { path: apiPath, origins: corsOrigins(env), routes: await routesOf(env, appUrl, apiPath, toolScopes.ok ? toolScopes.map : null) } }
					: {}),
			};
		},
		admit(_app, claims) {
			return allowedBy(env, claims) ? null : json(403, { error: 'forbidden', error_description: "You don't have access to this app" });
		},
		onToolCalls:
			env.LOG_TOOL_CALLS === 'true'
				? async ({ claims, calls, response, ms }) => {
						for (const { call, status } of await toolCallOutcomes(calls, response)) {
							console.log(JSON.stringify({ event: 'tool_call', tool: call.tool, status, sub: claims.sub, ms, http: response.status }));
						}
					}
				: undefined,
		onApiCall:
			env.LOG_TOOL_CALLS === 'true'
				? async ({ sub, method, route, tool, response, ms }) => {
						console.log(JSON.stringify({ event: 'api_call', tool, route: `${method} ${route}`, status: response.status < 400 ? 'ok' : 'error', sub, ms, http: response.status }));
					}
				: undefined,
	});
}

/** The env-configured gateway worker, with code-level options (see GatewayWorkerOptions). */
export function createGatewayWorker(workerOptions: GatewayWorkerOptions = {}) {
	return {
		async fetch(request: Request, env: GatewayEnv, ctx?: { waitUntil(p: Promise<unknown>): void }): Promise<Response> {
			const problem = configProblem(env);
			if (problem) {
				console.error(`[gateway] not configured: ${problem}`);
				return json(500, { error: 'gateway_not_configured', error_description: problem });
			}
			try {
				return await gatewayFor(env, workerOptions).fetch(request, ctx);
			} catch (err) {
				console.error('[gateway] unhandled error', err);
				return json(502, { error: 'bad_gateway' });
			}
		},
	};
}

export default createGatewayWorker();
