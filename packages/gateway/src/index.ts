/**
 * @buildee/gateway: OAuth in front of an MCP server, against any OpenID Connect provider.
 *
 *   - `worker.ts` (the package's default worker): a ready-to-deploy gateway configured by env vars.
 *   - `createGateway`: the same logic with hooks, to build your own deployment (several apps,
 *     custom routing, rate limits, tool-call storage).
 */
export { createGateway, identityFrom, json, AppUnavailableError, PRM_PATH, blockedReply } from './core.js';
export type { GatewayApp, GatewayOptions, ToolCallsEvent, ToolCallBlock, WaitUntil, GatewayApiRoute, ApiCallEvent } from './core.js';
export { matchRoute, originAllowed, corsHeaders, withCors, apiJson, routesFromOpenApi, DEV_ORIGIN, API_TOKEN_KID_PREFIX } from './api.js';
export {
	verifyAccessToken,
	scopesOf,
	clearJwksCache,
	JwksUnavailableError,
	TokenError,
	KEYS_TTL_MS,
	KEYS_STALE_GRACE_MS,
	REFETCH_MIN_MS,
} from './jwks.js';
export type { AccessClaims, VerifyOptions, JwkSet } from './jwks.js';
export { applyIdentity, stripClientHeaders } from './signing.js';
export { requiredScopes, missingScopes, hasToolScopes, declaredScopes, heldScopes, filterToolsList, rpcMessages } from './scopes.js';
export type { ToolScopeMap } from './scopes.js';
export { toolCallsIn, rpcResponsesIn, toolCallOutcomes } from './logging.js';
export type { ToolCall, RpcResponse, ToolCallOutcome } from './logging.js';
export { default as gatewayWorker, createGatewayWorker, gatewayFor, allowedBy, discoverJwksUrl, clearDiscoveryCache, clearRouteCache, configProblem, corsOrigins } from './worker.js';
export type { GatewayEnv, ToolScopesSetting, GatewayWorkerOptions } from './worker.js';
export { parseToolScopes } from './worker.js';
