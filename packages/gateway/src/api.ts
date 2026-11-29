/**
 * The API path's pieces that need no gateway state (D39, contract §5.7): matching a request to
 * the app's route table, the CORS rules, and the error envelope every /api refusal uses.
 */
import type { GatewayApiRoute } from './core.js';

/** The one wildcard origin: any port on localhost over http (frontend development). */
export const DEV_ORIGIN = 'http://localhost:*';

const matchers = new WeakMap<GatewayApiRoute, RegExp>();

function matcherFor(route: GatewayApiRoute): RegExp {
	let re = matchers.get(route);
	if (!re) {
		const source = route.path
			.split(/(\{[^/{}]+\})/)
			.map((part) => (/^\{[^/{}]+\}$/.test(part) ? '[^/]+' : part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
			.join('');
		re = new RegExp(`^${source}/?$`);
		matchers.set(route, re);
	}
	return re;
}

/** The route `method` and `pathname` call, or null. A literal segment wins over a parameter. */
export function matchRoute(routes: readonly GatewayApiRoute[], method: string, pathname: string): GatewayApiRoute | null {
	const m = method.toUpperCase();
	const hits = routes.filter((r) => r.method.toUpperCase() === m && matcherFor(r).test(pathname));
	if (hits.length <= 1) return hits[0] ?? null;
	// /invoices/overdue before /invoices/{id}: fewer parameters is more specific
	return hits.sort((a, b) => (a.path.match(/\{/g)?.length ?? 0) - (b.path.match(/\{/g)?.length ?? 0))[0];
}

/** Whether a browser `Origin` may call the API: listed exactly, or localhost when DEV_ORIGIN is. */
export function originAllowed(origins: readonly string[], origin: string | null): origin is string {
	if (!origin) return false;
	if (origins.includes(origin)) return true;
	return origins.includes(DEV_ORIGIN) && /^http:\/\/localhost(:\d{1,5})?$/.test(origin);
}

const ALLOW_METHODS = 'GET, POST, PUT, PATCH, DELETE';

/** CORS response headers for `origin` (never `*`, no credentials), or none when it isn't allowed. */
export function corsHeaders(origins: readonly string[], origin: string | null): Record<string, string> {
	if (!originAllowed(origins, origin)) return {};
	return {
		'Access-Control-Allow-Origin': origin,
		Vary: 'Origin',
		'Access-Control-Allow-Methods': ALLOW_METHODS,
		'Access-Control-Allow-Headers': 'Authorization, Content-Type',
		'Access-Control-Expose-Headers': 'WWW-Authenticate, Retry-After',
		'Access-Control-Max-Age': '600',
	};
}

/** `response` with its CORS headers (the app's or the gateway's) replaced by `cors`. */
export function withCors(response: Response, cors: Record<string, string>): Response {
	const out = new Response(response.body, response);
	const doomed: string[] = [];
	out.headers.forEach((_, name) => {
		if (name.toLowerCase().startsWith('access-control-')) doomed.push(name);
	});
	for (const name of doomed) out.headers.delete(name);
	for (const [name, value] of Object.entries(cors)) {
		if (name === 'Vary') out.headers.append('Vary', value);
		else out.headers.set(name, value);
	}
	return out;
}

/** An /api error in the shared envelope (the framework uses the same shape). */
export function apiJson(status: number, code: string, message: string, headers: Record<string, string> = {}): Response {
	return new Response(JSON.stringify({ error: code, message }), {
		status,
		headers: { 'Content-Type': 'application/json', ...headers },
	});
}

const CODE_BY_STATUS: Record<number, string> = {
	400: 'VALIDATION_ERROR',
	401: 'UNAUTHORIZED',
	402: 'USAGE_LIMIT_REACHED',
	403: 'FORBIDDEN',
	404: 'NOT_FOUND',
	429: 'RATE_LIMITED',
	503: 'TEMPORARILY_UNAVAILABLE',
};

/**
 * A refusal from a shared hook (`admit`, written for /mcp as `{ error, error_description }`) in
 * the API envelope, keeping its status and headers such as Retry-After.
 */
export async function asApiError(response: Response): Promise<Response> {
	let body: { error?: unknown; error_description?: unknown; message?: unknown } = {};
	try {
		body = (await response.clone().json()) as typeof body;
	} catch {
		// Not JSON: the status says enough
	}
	const code = CODE_BY_STATUS[response.status] ?? (typeof body.error === 'string' ? body.error.toUpperCase() : 'ERROR');
	const message =
		typeof body.error_description === 'string' ? body.error_description : typeof body.message === 'string' ? body.message : code;
	const headers: Record<string, string> = {};
	response.headers.forEach((value, name) => {
		const n = name.toLowerCase();
		if (n !== 'content-type' && n !== 'content-length' && !n.startsWith('access-control-')) headers[name] = value;
	});
	return apiJson(response.status, code, message, headers);
}

/** The `kid` in a JWT's header, or null. */
export function peekKid(token: string): string | null {
	const head = token.split('.')[0];
	if (!head) return null;
	try {
		const b64 = head.replace(/-/g, '+').replace(/_/g, '/');
		const header = JSON.parse(atob(b64 + '='.repeat((4 - (b64.length % 4)) % 4))) as { kid?: unknown };
		return typeof header.kid === 'string' ? header.kid : null;
	} catch {
		return null;
	}
}

/** Key ids of Builduo's API-token signing keys start with this. */
export const API_TOKEN_KID_PREFIX = 'api-token-';

const METHODS = ['get', 'post', 'put', 'patch', 'delete'] as const;

/**
 * The route table in an app's OpenAPI document (`/openapi.json`, as the framework writes it):
 * `security: []` is a public route, the `oauth2` requirement lists its scopes, `x-buildee-tool`
 * names the tool it is the HTTP face of. Paths outside `apiPath`, and the admin channel, are left
 * out. Builduo derives the same table when it publishes the gateway config.
 */
export function routesFromOpenApi(doc: unknown, apiPath = '/api'): GatewayApiRoute[] {
	const paths = (doc as { paths?: Record<string, Record<string, any>> } | null)?.paths;
	if (!paths || typeof paths !== 'object') return [];
	const routes: GatewayApiRoute[] = [];
	for (const [path, item] of Object.entries(paths)) {
		if (!path.startsWith(`${apiPath}/`) || path === `${apiPath}/external` || path.startsWith(`${apiPath}/external/`)) continue;
		for (const method of METHODS) {
			const op = item?.[method];
			if (!op || typeof op !== 'object') continue;
			const security = Array.isArray(op.security) ? op.security : null;
			const oauth = security?.find((r: unknown) => !!r && typeof r === 'object' && 'oauth2' in r)?.oauth2;
			routes.push({
				method: method.toUpperCase(),
				path,
				public: !!security && security.length === 0,
				...(typeof op['x-buildee-tool'] === 'string' ? { tool: op['x-buildee-tool'] } : {}),
				scopes: Array.isArray(oauth) ? oauth.filter((s: unknown): s is string => typeof s === 'string') : [],
			});
		}
	}
	return routes;
}
