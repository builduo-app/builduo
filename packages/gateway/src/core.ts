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
 * admission rules such as access lists or rate limits (`admit`), which scopes each tool needs
 * (`toolScopes`) and which the caller still holds (`currentScopes`), and what to do with tool-call
 * records (`onToolCalls`). The standalone worker (worker.ts) and Builduo's dispatch worker are
 * both thin deployments of this.
 */
import { isInternalPath } from './contract.js';
import { JwksUnavailableError, scopesOf, TokenError, verifyAccessToken, type AccessClaims } from './jwks.js';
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
	const audienceFor = options.audience ?? ((app: App) => app.appUrl);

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
