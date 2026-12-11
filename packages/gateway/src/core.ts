/**
 * The Builduo gateway (D8, D19, contract §5): OAuth in front of an MCP server, so the server
 * never handles tokens.
 *
 * On the app's MCP path it requires an access token from the configured OpenID provider for
 * this app, removes anything the client could forge and adds identity headers signed with the
 * app's secret, which the framework (or @builduo/gateway-auth) verifies. It serves the app's
 * RFC 9728 protected-resource metadata, pointing MCP clients at the provider. The app's HTTP
 * routes under the API path (D39, `/api`) get the same checks, per-origin CORS and one record per
 * call; `<api>/external` is Builduo's admin channel. Every other path passes through minus
 * client-sent X-Builduo-* headers, except platform-internal /__* paths, which are never forwarded.
 *
 * Deployment-specific parts are hooks: which app a request is for (`resolveApp`), extra
 * admission rules such as access lists or rate limits (`admit`), which scopes each tool needs
 * (`toolScopes`) and which the caller still holds (`currentScopes`), and what to do with tool-call
 * records (`onToolCalls`). The standalone worker (worker.ts) and Builduo's dispatch worker are
 * both thin deployments of this.
 */
import { BUILDUO_PRINCIPAL, isInternalPath } from './contract.js';
import { API_TOKEN_KID_PREFIX, apiJson, asApiError, corsHeaders, matchRoute, peekKid, withCors } from './api.js';
import { JwksUnavailableError, scopesOf, TokenError, verifyAccessToken, type AccessClaims, type JwkSet } from './jwks.js';
import { applyIdentity, stripClientHeaders } from './signing.js';
import { toolCallsIn, type ToolCall } from './logging.js';
import { declaredScopes, filterToolsList, hasToolScopes, heldScopes, missingScopes, rpcMessages, type ToolScopeMap } from './scopes.js';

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
	/**
	 * The app's HTTP API (D39): its route table and the browser origins allowed to call it. Absent:
	 * the app publishes no API yet and the API path answers 404 (except Builduo's admin channel).
	 */
	api?: { path: string; origins: string[]; routes: GatewayApiRoute[] };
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
	jwksUrl?: string | (() => Promise<string>);
	/**
	 * The provider's keys themselves, instead of `jwksUrl`: for a provider in the same worker
	 * (@builduo/issuer's single layout), so the gateway never fetches its own JWKS. A key set or a
	 * function returning one. Exactly one of `jwksUrl` and `jwks` must be set.
	 */
	jwks?: JwkSet | (() => JwkSet | Promise<JwkSet>);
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
	/**
	 * The scopes each tool needs, by tool name (D7). A call to a tool outside the caller's scopes
	 * is refused with 403 `insufficient_scope` before the app sees it, and `tools/list` replies
	 * leave out tools the caller can't call. Tools not listed need no scope. None: no tool checks.
	 */
	toolScopes?(app: App): ToolScopeMap | null | undefined;
	/**
	 * The scopes the caller may hold right now, for scopes taken away after the token was issued:
	 * token scopes outside this list are dropped before the checks and the signed identity. Null
	 * (or no hook) trusts the token's scopes as they are.
	 */
	currentScopes?(app: App, claims: AccessClaims): readonly string[] | null | undefined;
	/**
	 * Refuse the app's tool calls for now (a usage limit reached, a paused app): tools/call
	 * messages get a tool error carrying `code` and `message`, written for the AI client to pass
	 * on, and never reach the app. tools/list and every other method still go through. Null lets
	 * calls through.
	 */
	blockToolCalls?(app: App, claims: AccessClaims): ToolCallBlock | null | undefined;
	/** Called after a forwarded MCP request that contained tools/call messages. */
	onToolCalls?(event: ToolCallsEvent<App>): Promise<void>;
	/** Shown in the 401 body. */
	tokenDescription?: string;

	// ── The API path (D39) ──────────────────────────────────────────
	/** Where the app's HTTP routes live when `app.api` doesn't say (default `/api`). */
	apiPath?: string;
	/**
	 * Admission for a public route (no token): typically the app's rate limit. A Response refuses
	 * (translated to the API's error envelope).
	 */
	admitPublic?(app: App, request: Request): Promise<Response | null> | Response | null;
	/**
	 * Builduo API tokens (`kid` starting `api-token-`), for calls from the developer's own server.
	 * Verified against their own key set, with `token_use` (default `api`), the app audience and the
	 * tenant; `allowed` says whether the token id (`jti`) is still active. Unset: such tokens are
	 * refused like any unknown token.
	 */
	apiTokens?: {
		jwksUrl: string | (() => Promise<string>);
		tokenUse?: string;
		allowed(app: App, tokenId: string): boolean;
	};
	/**
	 * Builduo's admin channel, `<apiPath>/external/*`: only a token from the provider's own keys
	 * with this `token_use` (default `admin`), signed to the app as the `builduo` principal. Unset:
	 * the channel answers 404.
	 */
	admin?: { tokenUse?: string; jwksUrl?: string | (() => Promise<string>) };
	/** Called after each API request that reached the app on a known route. */
	onApiCall?(event: ApiCallEvent<App>): Promise<void>;
}

/** One route of the app's API, from its OpenAPI document. */
export interface GatewayApiRoute {
	method: string;
	/** Full path template, e.g. `/api/invoices/{id}`. */
	path: string;
	/** No token needed. */
	public: boolean;
	/** The tool this route is the HTTP face of (its metering key). */
	tool?: string;
	/** Scopes the route needs, all of them. */
	scopes: string[];
}

/** One API request that reached the app (6.6): metadata only, never the concrete path or query. */
export interface ApiCallEvent<App extends GatewayApp> {
	app: App;
	/** The caller's subject; empty on a public route. */
	sub: string;
	clientId: string;
	method: string;
	/** The route template, `/api/invoices/{id}`. */
	route: string;
	/** The metering key: the route's tool, else `<METHOD> <template>`. */
	tool: string;
	/** The request's input for opted-in I/O logs only: its JSON body, else its query values. */
	input: unknown;
	/** A clone of the app's answer, safe to read. */
	response: Response;
	ms: number;
}

/** Why tool calls are refused, as `blockToolCalls` reports it. */
export interface ToolCallBlock {
	/** A stable code, e.g. USAGE_LIMIT_REACHED. */
	code: string;
	/** What happened and how to fix it, in words a person reads. */
	message: string;
}

/**
 * The reply to a request carrying tools/call while calls are blocked: each tools/call gets a tool
 * error (`isError`, the text an MCP client shows its model); any other request in the same batch
 * gets a JSON-RPC error asking to send it on its own. Notifications get nothing.
 */
export function blockedReply(parsed: unknown, block: ToolCallBlock): Response {
	const text = `${block.code}: ${block.message}`;
	const answer = (m: { method?: unknown; id?: unknown }) =>
		m.method === 'tools/call'
			? {
					jsonrpc: '2.0',
					id: m.id,
					result: { content: [{ type: 'text', text }], structuredContent: { error: block.code, message: block.message }, isError: true },
				}
			: { jsonrpc: '2.0', id: m.id, error: { code: -32600, message: `Send this request without tools/call: ${text}` } };
	if (!Array.isArray(parsed)) return json(200, answer(parsed as { method?: unknown; id?: unknown }));
	const replies = rpcMessages(parsed)
		.filter((m) => m.id !== undefined && m.id !== null)
		.map(answer);
	return json(200, replies);
}

/** How a protected path answers a missing or bad token and unavailable keys. */
interface Refusals {
	unauthorized(error?: string): Response;
	unavailable(): Response;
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

/** An API request's input for I/O logs: its JSON body, else its query values. */
function inputOf(body: ArrayBuffer | null, url: URL): unknown {
	if (body && body.byteLength) {
		try {
			return JSON.parse(new TextDecoder().decode(body));
		} catch {
			return null;
		}
	}
	return Object.fromEntries(url.searchParams);
}

function isMcpPath(path: string, mcpPath: string) {
	return path === mcpPath || path.startsWith(`${mcpPath}/`);
}

/**
 * The identity the gateway signs for a verified token. An email the provider says is unverified
 * (`email_verified: false`) is left out: apps treat the signed email as the person's.
 */
export function identityFrom(claims: AccessClaims, app: GatewayApp, tenantClaim?: string, scopes: string[] = scopesOf(claims)) {
	const tenant = tenantClaim && typeof claims[tenantClaim] === 'string' ? (claims[tenantClaim] as string) : app.tenant;
	return {
		id: claims.sub,
		email: typeof claims.email === 'string' && claims.email_verified !== false ? claims.email : '',
		name: typeof claims.name === 'string' ? claims.name : '',
		scopes,
		tenant,
		clientId: typeof claims.client_id === 'string' ? claims.client_id : typeof claims.azp === 'string' ? claims.azp : '',
	};
}

export function createGateway<App extends GatewayApp>(options: GatewayOptions<App>) {
	if ((options.jwksUrl === undefined) === (options.jwks === undefined)) {
		throw new Error('createGateway: set exactly one of jwksUrl and jwks');
	}
	const audienceFor = options.audience ?? ((app: App) => app.appUrl);
	const providerJwks = options.jwks;
	/** Where the provider's keys come from, for verifyAccessToken. */
	async function providerKeys(url: string | (() => Promise<string>) | undefined = options.jwksUrl) {
		if (url === undefined) return { jwks: typeof providerJwks === 'function' ? providerJwks : () => providerJwks! };
		return { jwksUrl: typeof url === 'string' ? url : await url() };
	}

	/** The base scope, then every scope a tool declares: what a client may ask the provider for. */
	function scopesSupported(app: App): string[] {
		const declared = declaredScopes(options.toolScopes?.(app));
		return options.scope ? [options.scope, ...declared.filter((s) => s !== options.scope)] : declared;
	}

	function insufficientScope(app: App, tool: string, missing: string[], held: string[]) {
		const meta = `${app.appUrl}${PRM_PATH}`;
		// What to ask for on a step-up (MCP authorization): what the caller holds plus what's missing
		const wanted = [...new Set([...held, ...missing])].join(' ').replace(/["\\]/g, '');
		return json(
			403,
			{
				error: 'insufficient_scope',
				error_description: `Calling ${tool} needs ${missing.join(', ')}, which you haven't been granted for this app`,
				tool,
				missing_scopes: missing,
			},
			{
				'WWW-Authenticate': `Bearer error="insufficient_scope", scope="${wanted}", resource_metadata="${meta}"`,
				'Access-Control-Expose-Headers': 'WWW-Authenticate',
			},
		);
	}

	function metadata(app: App) {
		const supported = scopesSupported(app);
		return json(
			200,
			{
				resource: app.appUrl,
				authorization_servers: [options.issuer],
				bearer_methods_supported: ['header'],
				...(supported.length ? { scopes_supported: supported } : {}),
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

	/** The bearer token in `request`, or null. */
	function bearerOf(request: Request): string | null {
		const auth = request.headers.get('authorization') ?? '';
		return auth.toLowerCase().startsWith('bearer ') ? auth.slice(7).trim() : null;
	}

	/**
	 * The shared first steps for a person's access token (on /mcp and /api): verify it against the
	 * provider, check the tenant, then the deployment's admission rules. Claims, or the refusal.
	 */
	async function admitAccessToken(request: Request, app: App, token: string, refusal: Refusals): Promise<AccessClaims | Response> {
		let claims: AccessClaims;
		try {
			claims = await verifyAccessToken(token, {
				...(await providerKeys()),
				issuer: options.issuer,
				audience: audienceFor(app),
				scope: options.scope,
				tokenUse: options.tokenUse,
				audienceArray: options.audienceArray,
			});
		} catch (err) {
			if (err instanceof JwksUnavailableError) return refusal.unavailable();
			if (err instanceof TokenError) return refusal.unauthorized('invalid_token');
			throw err;
		}
		if (options.tenantClaim && claims[options.tenantClaim] !== app.tenant) return refusal.unauthorized('invalid_token');
		const refused = await options.admit?.(app, claims, request);
		return refused ?? claims;
	}

	const mcpRefusals = (app: App): Refusals => ({
		unauthorized: (error) => unauthorized(app, error),
		unavailable: () =>
			json(503, { error: 'temporarily_unavailable', error_description: 'Cannot verify tokens right now' }, { 'Retry-After': '5' }),
	});

	async function handleMcp(request: Request, app: App, url: URL, ctx?: WaitUntil): Promise<Response> {
		// CORS preflight carries no credentials; the app answers it
		if (request.method === 'OPTIONS') {
			const headers = new Headers(request.headers);
			stripClientHeaders(headers);
			return app.forward(rebuild(request, headers, null));
		}

		const token = bearerOf(request);
		if (!token) return unauthorized(app);
		const admitted = await admitAccessToken(request, app, token, mcpRefusals(app));
		if (admitted instanceof Response) return admitted;
		const claims = admitted;

		const body = request.method === 'GET' || request.method === 'HEAD' ? null : await request.arrayBuffer();
		const map = options.toolScopes?.(app);
		const enforce = hasToolScopes(map);
		const held = heldScopes(scopesOf(claims), options.currentScopes?.(app, claims), options.scope);

		const block = options.blockToolCalls?.(app, claims) ?? null;

		let parsed: unknown = undefined;
		if (body && request.method === 'POST' && (enforce || block || options.onToolCalls)) {
			try {
				parsed = JSON.parse(new TextDecoder().decode(body));
			} catch {
				// With tool scopes or a block the gateway must see every call: a body it can't read isn't forwarded
				if (enforce || block) {
					return json(400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error: the request body is not JSON' } });
				}
				parsed = undefined;
			}
		}
		const messages = parsed === undefined ? [] : rpcMessages(parsed);

		// Blocked: tool calls are answered here and never reach the app (nor the call records)
		if (block && messages.some((m) => m.method === 'tools/call')) return blockedReply(parsed, block);

		// Per-tool scopes: refuse before the app sees the call. One forbidden call refuses a batch.
		if (enforce) {
			for (const m of messages) {
				if (m.method !== 'tools/call') continue;
				const tool = typeof m.params?.name === 'string' ? m.params.name : '';
				const missing = missingScopes(map, tool, held);
				if (missing.length) return insufficientScope(app, tool, missing, held);
			}
		}
		const listIds = enforce ? messages.filter((m) => m.method === 'tools/list' && m.id !== undefined).map((m) => m.id) : [];

		const headers = new Headers(request.headers);
		await applyIdentity(headers, identityFrom(claims, app, options.tenantClaim, held), {
			secret: app.secrets[0],
			method: request.method,
			path: url.pathname,
		});

		const calls: ToolCall[] = options.onToolCalls && parsed !== undefined ? toolCallsIn(parsed) : [];

		const started = Date.now();
		let response = await app.forward(rebuild(request, headers, body));
		if (listIds.length && enforce) response = await filterToolsList(response, listIds, map, held);
		const ms = Date.now() - started;
		if (calls.length && options.onToolCalls) {
			const recording = options
				.onToolCalls({ app, claims, calls, response: response.clone(), ms })
				.catch((err) => console.error('[gateway] tool-call logging failed', err));
			if (ctx) ctx.waitUntil(recording);
		}
		return response;
	}

	// ── The API path (D39, contract §5.7–5.8) ─────────────────────────

	const apiPathOf = (app: App) => app.api?.path ?? options.apiPath ?? '/api';
	const underPath = (path: string, prefix: string) => path === prefix || path.startsWith(`${prefix}/`);
	const jwksOf = async (url: string | (() => Promise<string>)) => (typeof url === 'string' ? url : await url());

	function apiUnauthorized(app: App, error?: string) {
		const meta = `${app.appUrl}${PRM_PATH}`;
		const challenge = error ? `Bearer error="${error}", resource_metadata="${meta}"` : `Bearer resource_metadata="${meta}"`;
		return apiJson(401, 'UNAUTHORIZED', options.tokenDescription ?? 'An access token for this app is required', {
			'WWW-Authenticate': challenge,
		});
	}

	const apiRefusals = (app: App): Refusals => ({
		unauthorized: (error) => apiUnauthorized(app, error),
		unavailable: () => apiJson(503, 'TEMPORARILY_UNAVAILABLE', 'Cannot verify tokens right now', { 'Retry-After': '5' }),
	});

	/** A Builduo API token: its own keys, `token_use`, audience, tenant and an active id. */
	async function admitApiToken(request: Request, app: App, token: string): Promise<AccessClaims | Response> {
		const cfg = options.apiTokens!;
		let claims: AccessClaims;
		try {
			claims = await verifyAccessToken(token, {
				jwksUrl: await jwksOf(cfg.jwksUrl),
				issuer: options.issuer,
				audience: audienceFor(app),
				tokenUse: cfg.tokenUse ?? 'api',
				audienceArray: false,
				allowNoExpiry: true,
			});
		} catch (err) {
			if (err instanceof JwksUnavailableError) return apiRefusals(app).unavailable();
			if (err instanceof TokenError) return apiUnauthorized(app, 'invalid_token');
			throw err;
		}
		const jti = typeof claims.jti === 'string' ? claims.jti : '';
		if (options.tenantClaim && claims[options.tenantClaim] !== app.tenant) return apiUnauthorized(app, 'invalid_token');
		if (!jti || !cfg.allowed(app, jti)) return apiUnauthorized(app, 'invalid_token');
		const refused = await options.admit?.(app, claims, request);
		return refused ?? claims;
	}

	async function handleApi(request: Request, app: App, url: URL, ctx?: WaitUntil): Promise<Response> {
		if (!app.api) return apiJson(404, 'NOT_FOUND', 'This app has no API');
		const cors = corsHeaders(app.api.origins, request.headers.get('origin'));
		const reply = async (response: Response, refusal = false) =>
			withCors(refusal && !response.ok ? await asApiError(response) : response, cors);

		// Preflight: answered here, never forwarded or recorded
		if (request.method === 'OPTIONS') {
			if (!Object.keys(cors).length) return apiJson(403, 'FORBIDDEN', 'This origin may not call this API');
			return withCors(new Response(null, { status: 204 }), cors);
		}

		const route = matchRoute(app.api.routes, request.method, url.pathname);
		const body = request.method === 'GET' || request.method === 'HEAD' ? null : await request.arrayBuffer();
		const headers = new Headers(request.headers);

		const forward = async (sub: string, clientId: string) => {
			const started = Date.now();
			const response = await app.forward(rebuild(request, headers, body));
			const ms = Date.now() - started;
			if (route && options.onApiCall) {
				const recording = options
					.onApiCall({
						app,
						sub,
						clientId,
						method: request.method.toUpperCase(),
						route: route.path,
						tool: route.tool ?? `${route.method.toUpperCase()} ${route.path}`,
						input: inputOf(body, url),
						response: response.clone(),
						ms,
					})
					.catch((err) => console.error('[gateway] API call logging failed', err));
				if (ctx) ctx.waitUntil(recording);
			}
			return reply(response);
		};

		// Public route: no token, no identity; the app's rate limit and the block still apply
		if (route?.public) {
			await applyIdentity(headers, null, null);
			const refused = await options.admitPublic?.(app, request);
			if (refused) return reply(refused, true);
			const block = options.blockToolCalls?.(app, { sub: '' } as AccessClaims);
			if (block) return reply(apiJson(402, block.code, block.message));
			return forward('', '');
		}

		const token = bearerOf(request);
		if (!token) return reply(apiUnauthorized(app));
		const isApiToken = !!options.apiTokens && (peekKid(token) ?? '').startsWith(API_TOKEN_KID_PREFIX);
		const admitted = isApiToken ? await admitApiToken(request, app, token) : await admitAccessToken(request, app, token, apiRefusals(app));
		if (admitted instanceof Response) return reply(admitted, true);
		const claims = admitted;

		// An API token holds what its creator is granted now; an OAuth token what it carries, narrowed
		const current = options.currentScopes?.(app, claims);
		const held = isApiToken ? [...(current ?? [])] : heldScopes(scopesOf(claims), current, options.scope);

		const block = options.blockToolCalls?.(app, claims);
		if (block) return reply(apiJson(402, block.code, block.message));

		if (route) {
			const missing = route.scopes.filter((s) => !held.includes(s));
			if (missing.length) {
				const wanted = [...new Set([...held, ...missing])].join(' ').replace(/["\\]/g, '');
				return reply(
					apiJson(403, 'INSUFFICIENT_SCOPE', `${request.method.toUpperCase()} ${route.path} needs ${missing.join(', ')}, which you haven't been granted for this app`, {
						'WWW-Authenticate': `Bearer error="insufficient_scope", scope="${wanted}", resource_metadata="${app.appUrl}${PRM_PATH}"`,
					}),
				);
			}
		}

		const identity = identityFrom(claims, app, options.tenantClaim, held);
		if (isApiToken) identity.clientId = `api-token:${claims.jti}`;
		await applyIdentity(headers, identity, { secret: app.secrets[0], method: request.method, path: url.pathname });
		return forward(claims.sub, identity.clientId);
	}

	/** Builduo's admin channel: Builduo's own token only, signed as the `builduo` principal. */
	async function handleAdmin(request: Request, app: App, url: URL): Promise<Response> {
		const noCors = (response: Response) => withCors(response, {});
		if (!options.admin) return apiJson(404, 'NOT_FOUND', 'Not found');
		const token = bearerOf(request);
		if (!token || (peekKid(token) ?? '').startsWith(API_TOKEN_KID_PREFIX)) return apiJson(401, 'UNAUTHORIZED', 'Builduo only');
		let claims: AccessClaims;
		try {
			claims = await verifyAccessToken(token, {
				...(await providerKeys(options.admin.jwksUrl ?? options.jwksUrl)),
				issuer: options.issuer,
				audience: audienceFor(app),
				tokenUse: options.admin.tokenUse ?? 'admin',
				audienceArray: false,
			});
		} catch (err) {
			if (err instanceof JwksUnavailableError) return apiRefusals(app).unavailable();
			if (err instanceof TokenError) return apiJson(401, 'UNAUTHORIZED', 'Builduo only');
			throw err;
		}
		// Minted for this project: a token for another app at the same address can't be used here
		if (options.tenantClaim && claims[options.tenantClaim] !== app.tenant) return apiJson(401, 'UNAUTHORIZED', 'Builduo only');
		const body = request.method === 'GET' || request.method === 'HEAD' ? null : await request.arrayBuffer();
		const headers = new Headers(request.headers);
		await applyIdentity(
			headers,
			{ id: claims.sub, email: '', name: '', scopes: [], clientId: '', tenant: app.tenant, principal: BUILDUO_PRINCIPAL },
			{ secret: app.secrets[0], method: request.method, path: url.pathname },
		);
		return noCors(await app.forward(rebuild(request, headers, body)));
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

			const apiPath = apiPathOf(app);
			if (underPath(url.pathname, `${apiPath}/external`)) return handleAdmin(request, app, url);
			if (underPath(url.pathname, apiPath)) return handleApi(request, app, url, ctx);

			// Other paths: the app's own routes and auth
			const headers = new Headers(request.headers);
			stripClientHeaders(headers, true);
			const body = request.method === 'GET' || request.method === 'HEAD' ? null : await request.arrayBuffer();
			return app.forward(rebuild(request, headers, body));
		},
	};
}
