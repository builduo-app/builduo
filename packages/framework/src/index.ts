import type { z } from "zod";
import type { ModuleConfig, ServiceDefinition } from "./types.js";

// Re-export all core types
export type {
  TransportType,
  HttpMethod,
  ApiContentType,
  ServiceExposure,
  ServiceContext,
  ServiceDefinition,
  ModuleConfig,
  EnvDeclaration,
  DependencyDeclaration,
  WebSocketHandler,
} from "./types.js";

export { ValidationError, ServiceError } from "./types.js";

// Registry
export { ModuleRegistry } from "./registry.js";
export type { ValidationResult } from "./registry.js";

// API Router
export { ApiRouter } from "./api-router.js";

// MCP Server
export { McpServerAdapter } from "./mcp-server.js";
export type { McpHttpHandler } from "./mcp-server.js";

// Scheduler
export { Scheduler } from "./scheduler.js";

// Queue Worker
export { QueueWorker } from "./queue-worker.js";

// Service Context Factory
export { createServiceContext } from "./context.js";
export type { QueueEnvelope } from "./context.js";

// Auth Middleware
export { AuthMiddleware } from "./auth.js";
export type { AuthUser, AuthSession, BetterAuthAPI, AuthSource, DualAuthJwksConfig } from "./auth.js";

// RBAC Middleware
export { RbacMiddleware, isValidPermission, hasPermission, resolveDataScope } from "./rbac.js";
export type { PermissionResolver, DataScope, ResolvedPermission } from "./rbac.js";

// File upload Zod helper
export { zFile } from "./zod-file.js";
export type { ZFileOptions } from "./zod-file.js";

// Transport Layer
export { TransportLayer } from "./transport.js";
export type { TransportLayerOptions } from "./transport.js";

// AI Orchestrator helpers (no cloudflare:workers dependency)
export { buildToolDefinitions } from "./orchestrator-helpers.js";
export type { AIToolDefinition } from "./orchestrator-helpers.js";
export type { OrchestratorAgentConfig } from "./orchestrator-agent.js";

// Database Layer
export { createDrizzleClient, aggregateSchemas } from "./database.js";
export type { DrizzleClient } from "./database.js";

// MCP Auth (OAuth 2 / RFC 9728 + RFC 8414)
export {
  mcpBearerAuth,
  protectedResourceHandler,
  authServerMetadataHandler,
  buildProtectedResourceMetadata,
  buildAuthServerMetadata,
} from "./mcp-auth.js";
export type { McpSessionValidator } from "./mcp-auth.js";

// JWKS Auth (main app → generated app JWT verification)
export { JwksClient, JwksError } from "./jwks.js";
export type { JsonWebKeyRSA, JwksResponse, JwtClaims, JwksClientOptions } from "./jwks.js";
export { JwksAuthMiddleware } from "./jwks-auth.js";
export type { JwksAuthOptions } from "./jwks-auth.js";
export { BuilduoTokenVerifier, API_TOKEN_KID_PREFIX, parseTokenIds } from "./token-verifier.js";
export type { TokenVerifierOptions, VerifyOptions } from "./token-verifier.js";

// UI Schema (declarative UI returned by tool handlers)
export { parseUiSchema, uiComponentSchema, uiActionSchema } from "./ui-schema.js";
export type {
  UiSchema,
  UiComponent,
  UiAction,
  UiFormAction,
  UiText,
  UiButton,
  UiCard,
  UiTable,
  UiTableColumn,
  UiForm,
  UiFormField,
  UiContainer,
} from "./ui-schema.js";

// App Builder (high-level app wiring)
export { AppBuilder } from "./app-builder.js";
export type {
  AppBuilderConfig,
  AppFeatures,
  AppOrchestratorConfig,
  AuthHandler,
  CreateAuthFn,
  DecryptPasswordFn,
  AuthPages,
  BuiltApp,
} from "./app-builder.js";

// Integrations (OpenConnector client for external services)
export { createIntegrationsClient } from "./integrations.js";
export type { IntegrationsEnv, IntegrationsClient } from "./integrations.js";

// ── Helper Functions ────────────────────────────────────────────────

/**
 * Identity helper that provides type inference for module configs.
 * Returns the config as-is — the value is in the type checking.
 */
export function defineModule(config: ModuleConfig): ModuleConfig {
  return config;
}

/**
 * Identity helper that provides type inference for service definitions.
 * Returns the definition as-is — the value is in the type checking.
 */
export function defineService<
  TInput extends z.ZodType,
  TOutput extends z.ZodType,
>(
  definition: ServiceDefinition<TInput, TOutput>,
): ServiceDefinition<TInput, TOutput> {
  return definition;
}
