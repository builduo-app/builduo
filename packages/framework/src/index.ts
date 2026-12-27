import type { z } from "zod";
import type { ModuleConfig, ServiceDefinition } from "./types.js";

// Re-export all core types
export type {
  TransportType,
  HttpMethod,
  ApiContentType,
  ServiceExposure,
  ToolAnnotations,
  ServiceContext,
  ServiceDefinition,
  Secrets,
  ModuleConfig,
  EnvDeclaration,
  DependencyDeclaration,
} from "./types.js";

export { ValidationError, ServiceError } from "./types.js";

// Registry
export { ModuleRegistry } from "./registry.js";
export type { ValidationResult } from "./registry.js";

// HTTP routes under /api and their OpenAPI document (D39)
export { HttpRouter, API_PREFIX, apiError, operationIdFor, openApiDocument } from "./http-router.js";
export type { DocumentEnv } from "./http-router.js";

// MCP Server
export { McpServerAdapter } from "./mcp-server.js";
export type { McpHttpHandler } from "./mcp-server.js";

// Scheduler
export { Scheduler } from "./scheduler.js";

// Queue Worker
export { QueueWorker } from "./queue-worker.js";

// Neutral building blocks (D34)
export {
  createR2Storage,
  createWorkersAiClient,
  createPgVectors,
  unavailableVectors,
  VectorsUnavailableError,
  VECTORS_TABLE,
  DEFAULT_TEXT_MODEL,
  DEFAULT_EMBEDDING_MODEL,
} from "./building-blocks.js";
export type {
  Storage,
  StorageBody,
  StoredObject,
  StoredFile,
  AiClient,
  AiMessage,
  GenerateOptions,
  Vectors,
  VectorItem,
  VectorMatch,
  VectorsUnavailable,
} from "./building-blocks.js";

// tool() shorthand (plan 3.1)
export { tool, route, defineTools } from "./tool.js";
export { page, isReservedPagePath, RESERVED_PAGE_PATHS } from "./page.js";
export type { PageOptions, PageDefinition, PageContext, PageMethod } from "./page.js";
export type { ToolOptions, ToolUi, DefineToolsOptions, RouteOptions, RouteSpec } from "./tool.js";

// Service Context Factory
export { createServiceContext, createSecrets, MissingDatabaseError } from "./context.js";
export type { QueueEnvelope } from "./context.js";

// Auth: every caller is signed by the gateway (/mcp, /api, /api/external)
export { authenticate, userFromContext } from "./auth.js";
export type { AuthUser, AuthSource } from "./auth.js";
export {
  BUILDUO_PRINCIPAL,
  verifyGatewayRequest,
  signGatewayHeaders,
  gatewaySecrets,
  gatewaySignedString,
  GatewayAuthError,
  GATEWAY_HEADERS,
  SIGNATURE_WINDOW_SECONDS,
} from "./gateway-auth.js";
export type { GatewayIdentity } from "./gateway-auth.js";
export {
  GATEWAY_HEADER_PREFIX,
  hmacSha256Hex,
  verifyGatewayHeaders,
  INTERNAL_PATH_PREFIX,
  isInternalPath,
  JOB_SIGNATURE_HEADER,
  signJob,
  verifyJob,
} from "./gateway-contract.js";

// ── Notifications (ctx.notify) ──────────────────────────────────────
export { createNotifier, NotifyError, NOTIFY_PATH, builduoOrigin } from "./notify.js";
export type { Notify, NotifyMessage, NotifyRecipient, NotifyResult } from "./notify.js";
export type { GatewayHeaderValues } from "./gateway-contract.js";

// File upload Zod helper
export { zFile } from "./zod-file.js";
export type { ZFileOptions } from "./zod-file.js";

// Database Layer
export { createDrizzleClient, createD1Client, databaseFromEnv, databaseUrl, isD1Binding, aggregateSchemas, D1_BINDING } from "./database.js";
export type { AppDatabase, D1Client, DrizzleClient, PostgresClient, Register } from "./database.js";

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
  BuiltApp,
} from "./app-builder.js";

// Builduo-connected switch and runtime building blocks (plan 4.2, 4.6)
export { isBuilduoConnected, platformOf, BUILDUO_CONNECTED_ENV, PLATFORM_ENV_KEY } from "./platform.js";
export type { BuilduoPlatform } from "./platform.js";

// Integrations (OpenConnector client for external services)
export {
  createIntegrationsClient,
  createConnectionsFromEnv,
  openConnectorBackend,
  userConnectionName,
  ACCOUNT_NOT_LINKED,
  parseAccountsConfig,
} from "./integrations.js";

// Connections: a connected service's own API through a broker-neutral interface (D36)
export { createConnections, ConnectionError } from "./connections.js";
export type {
  Connections,
  ConnectionsBackend,
  ConnectionRequest,
  ConnectionResponse,
  ConnectionMethod,
  ConnectionErrorCode,
  ServiceConnection,
} from "./connections.js";
export type { IntegrationsEnv, IntegrationsClient, AccountMode, AccountsConfig } from "./integrations.js";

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
