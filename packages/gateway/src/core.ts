/**
 * The Buildee gateway (D8, D19, contract §5): OAuth in front of an MCP server, so the server
 * never handles tokens.
 *
 * On the app's MCP path it requires an access token from the configured OpenID provider for
 * this app, removes anything the client could forge and adds identity headers signed with the
 * app's secret, which the framework (or @buildee/gateway-auth) verifies. It serves the app's
 * RFC 9728 protected-resource metadata, pointing MCP clients at the provider. Every other path
 * passes through minus client-sent X-Builduo-* headers, except platform-internal /__* paths,
 * which are never forwarded.
 *
 * Deployment-specific parts are hooks: which app a request is for (`resolveApp`), extra
 * admission rules such as access lists or rate limits (`admit`), and what to do with tool-call
 * records (`onToolCalls`). The standalone worker (worker.ts) and Builduo's dispatch worker are
 * both thin deployments of this.
 */
import { isInternalPath } from './contract.js';
import { JwksUnavailableError, scopesOf, TokenError, verifyAccessToken, type AccessClaims } from './jwks.js';
import { applyIdentity, stripClientHeaders } from './signing.js';
import { toolCallsIn, type ToolCall } from './logging.js';

export const PRM_PATH = '/.well-known/oauth-protected-resource';

/** One app behind the gateway. */
export interface GatewayApp {
	/** The app's public URL as clients see it: the OAuth resource and, by default, the audience. */
	appUrl: string;
	/** Where the MCP endpoint lives, e.g. `/mcp`. */
	mcpPath: string;
	/** Signing secrets, newest first; the gateway signs with the first. */
	secrets: string[];
	/** The data scope the app sees (`x-builduo-tenant`) when the token carries none. */
	tenant: string;
	/** Send a request on to the app. */
	forward(request: Request): Promise<Response>;
}

/** Thrown by `resolveApp` when the app's settings can't be read: the gateway answers 503. */
export class AppUnavailableError extends Error {}

export interface ToolCallsEvent<App extends GatewayApp> {
	app: App;
	claims: AccessClaims;
	calls: ToolCall[];
	/** A clone of the app's answer, safe to read. */
	response: Response;
	ms: number;
}

export interface GatewayOptions<App extends GatewayApp = GatewayApp> {
	/** The app for this request, or null when no app lives there (404). */
	resolveApp(url: URL, request: Request): Promise<App | null>;
	/** The OpenID provider: issuer and its JWKS URL (or a function that looks it up). */
	issuer: string;
	jwksUrl: string | (() => Promise<string>);
	/** The audience a token must carry for `app`; defaults to the app URL. */
	audience?: (app: App) => string;
	/** A scope every token must carry (Builduo: `mcp:tools`); advertised in the metadata. */
	scope?: string;
	/** A `token_use` value every token must carry (Builduo: `oauth`). */
	tokenUse?: string;
	/** Accept an array `aud` containing the audience (default true; see VerifyOptions). */
	audienceArray?: boolean;
	/**
	 * A claim naming the app's tenant. When set, a token must carry it and it must equal
	 * `app.tenant` (Builduo: `tenant`, the project id).
	 */
	tenantClaim?: string;
	/** Extra admission rules after the token checks (access lists, rate limits): a Response refuses. */
	admit?(app: App, claims: AccessClaims, request: Request): Promise<Response | null> | Response | null;
	/** Called after a forwarded MCP request that contained tools/call messages. */
	onToolCalls?(event: ToolCallsEvent<App>): Promise<void>;
	/** Shown in the 401 body. */
	tokenDescription?: string;
}

export interface WaitUntil {
	waitUntil(promise: Promise<unknown>): void;
}

export function json(status: number, body: unknown, headers: Record<string, string> = {}) {
	return new Response(JSON.stringify(body), {
		status,
		headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*', ...headers },
	});
}

function isMcpPath(path: string, mcpPath: string) {
	return path === mcpPath || path.startsWith(`${mcpPath}/`);
}

/**
 * The identity the gateway signs for a verified token. An email the provider says is unverified
 * (`email_verified: false`) is left out: apps treat the signed email as the person's.
 */
export function identityFrom(claims: AccessClaims, app: GatewayApp, tenantClaim?: string) {
	const tenant = tenantClaim && typeof claims[tenantClaim] === 'string' ? (claims[tenantClaim] as string) : app.tenant;
	return {
		id: claims.sub,
		email: typeof claims.email === 'string' && claims.email_verified !== false ? claims.email : '',
		name: typeof claims.name === 'string' ? claims.name : '',
		scopes: scopesOf(claims),
		tenant,
		clientId: typeof claims.client_id === 'string' ? claims.client_id : typeof claims.azp === 'string' ? claims.azp : '',
	};
}

export function createGateway<App extends GatewayApp>(options: GatewayOptions<App>) {
	const audienceFor = options.audience ?? ((app: App) => app.appUrl);

	function metadata(app: App) {
		return json(
			200,
			{
				resource: app.appUrl,
				authorization_servers: [options.issuer],
				bearer_methods_supported: ['header'],
				...(options.scope ? { scopes_supported: [options.scope] } : {}),
				resource_name: app.appUrl,
			},
			{ 'Cache-Control': 'public, max-age=300' },
		);
	}

	function unauthorized(app: App, error?: string) {
		const meta = `${app.appUrl}${PRM_PATH}`;
		const challenge = error ? `Bearer error="${error}", resource_metadata="${meta}"` : `Bearer resource_metadata="${meta}"`;
		return json(
			401,
			{ error: error ?? 'unauthorized', error_description: options.tokenDescription ?? 'An access token for this app is required' },
			{ 'WWW-Authenticate': challenge, 'Access-Control-Expose-Headers': 'WWW-Authenticate' },
		);
	}

	function rebuild(request: Request, headers: Headers, body: ArrayBuffer | null) {
		return new Request(request.url, {
			method: request.method,
			headers,
			body: body && body.byteLength ? body : undefined,
			redirect: 'manual',
		});
	}

	async function handleMcp(request: Request, app: App, url: URL, ctx?: WaitUntil): Promise<Response> {
		// CORS preflight carries no credentials; the app answers it
		if (request.method === 'OPTIONS') {
			const headers = new Headers(request.headers);
			stripClientHeaders(headers);
			return app.forward(rebuild(request, headers, null));
		}

		const auth = request.headers.get('authorization') ?? '';
		if (!auth.toLowerCase().startsWith('bearer ')) return unauthorized(app);

		let claims: AccessClaims;
		try {
			claims = await verifyAccessToken(auth.slice(7).trim(), {
				jwksUrl: typeof options.jwksUrl === 'string' ? options.jwksUrl : await options.jwksUrl(),
				issuer: options.issuer,
				audience: audienceFor(app),
				scope: options.scope,
				tokenUse: options.tokenUse,
				audienceArray: options.audienceArray,
			});
		} catch (err) {
			if (err instanceof JwksUnavailableError) {
				return json(503, { error: 'temporarily_unavailable', error_description: 'Cannot verify tokens right now' }, { 'Retry-After': '5' });
			}
			if (err instanceof TokenError) return unauthorized(app, 'invalid_token');
			throw err;
		}
		if (options.tenantClaim && claims[options.tenantClaim] !== app.tenant) return unauthorized(app, 'invalid_token');

		const refused = await options.admit?.(app, claims, request);
		if (refused) return refused;

		const body = request.method === 'GET' || request.method === 'HEAD' ? null : await request.arrayBuffer();
		const headers = new Headers(request.headers);
		await applyIdentity(headers, identityFrom(claims, app, options.tenantClaim), {
			secret: app.secrets[0],
			method: request.method,
			path: url.pathname,
		});

		let calls: ToolCall[] = [];
		if (options.onToolCalls && body && request.method === 'POST') {
			try {
				calls = toolCallsIn(JSON.parse(new TextDecoder().decode(body)));
			} catch {
				calls = [];
			}
		}

		const started = Date.now();
		const response = await app.forward(rebuild(request, headers, body));
		const ms = Date.now() - started;
		if (calls.length && options.onToolCalls) {
			const recording = options
				.onToolCalls({ app, claims, calls, response: response.clone(), ms })
				.catch((err) => console.error('[gateway] tool-call logging failed', err));
			if (ctx) ctx.waitUntil(recording);
		}
		return response;
	}

	return {
		async fetch(request: Request, ctx?: WaitUntil): Promise<Response> {
			const url = new URL(request.url);

			let app: App | null;
			try {
				app = await options.resolveApp(url, request);
			} catch (err) {
				if (err instanceof AppUnavailableError) {
					console.error('[gateway]', err.message);
					return json(503, { error: 'temporarily_unavailable' }, { 'Retry-After': '5' });
				}
				throw err;
			}
			if (!app) return json(404, { error: 'not_found', error_description: 'No app lives at this address' });

			// Platform-internal paths (/__jobs) are never reachable from outside
			if (isInternalPath(url.pathname)) return json(404, { error: 'not_found' });

			if (url.pathname === PRM_PATH || url.pathname.startsWith(`${PRM_PATH}/`)) return metadata(app);

			if (isMcpPath(url.pathname, app.mcpPath)) return handleMcp(request, app, url, ctx);

			// Other paths: the app's own routes and auth
			const headers = new Headers(request.headers);
			stripClientHeaders(headers, true);
			const body = request.method === 'GET' || request.method === 'HEAD' ? null : await request.arrayBuffer();
			return app.forward(rebuild(request, headers, body));
		},
	};
}
