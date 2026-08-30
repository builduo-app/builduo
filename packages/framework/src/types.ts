import { z } from "zod";
import type { DrizzleClient } from "./database.js";
import type { AuthUser } from "./auth.js";
import type { DataScope } from "./rbac.js";
import type { IntegrationsClient } from "./integrations.js";

// ── Transport & HTTP ────────────────────────────────────────────────

/** Transport type for service exposure */
export type TransportType = "http" | "websocket";

/** HTTP methods for API endpoints */
export type HttpMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

/** Content type for API request bodies */
export type ApiContentType = "json" | "multipart";

// ── Service Exposure (the "decorator") ──────────────────────────────

/** Service exposure configuration */
export interface ServiceExposure {
  /** Expose as API endpoint */
  api?: {
    path: string;
    method: HttpMethod;
    description?: string;
    tags?: string[];
    transport?: TransportType; // defaults to "http"
    auth?: boolean; // defaults to true
    permission?: string; // e.g. "tasks:create"
    /** Body content type — defaults to "json". Use "multipart" for file uploads. */
    contentType?: ApiContentType;
  };
  /** Expose as MCP tool */
  mcp?: {
    name: string;
    description: string;
    /** When true, the tool is registered as an MCP App — handler's `ui` return is rendered in external hosts via ui:// resource */
    ui?: {
      enabled: true;
      /** 'form' = show UI before tool execution so user fills inputs. 'result' (default) = show UI after tool completes with output data. */
      mode?: "form" | "result";
      /** Custom HTML to render in form mode instead of the auto-generated schema form. Supports data-submit-tool forms for submission. */
      customHtml?: string;
    };
  };
  /** Expose as cron-scheduled task */
  schedule?: {
    cron: string;
  };
  /** Expose as queue worker for long-running tasks */
  queue?: {
    name: string;
    batchSize?: number; // default: 10
    retries?: number; // default: 3
  };
}

// ── Service Context ─────────────────────────────────────────────────

/** The typed context injected into every service handler */
export interface ServiceContext {
  db: DrizzleClient;
  r2: R2Bucket;
  ai: Ai;
  env: CloudflareBindings;
  user?: AuthUser;
  /** Effective data scope for the current request's permission ('all' | 'own'). Undefined for non-HTTP contexts (cron, queue). */
  dataScope?: DataScope;
  /** The raw incoming Request — available when the service is invoked via HTTP */
  request?: Request;
  /**
   * Pre-scoped OpenConnector integrations client for the current user.
   * Only present on authenticated HTTP requests where the user has a
   * provisioned per-user token. Undefined for cron/queue contexts.
   */
  oomol?: IntegrationsClient;
  waitUntil: (promise: Promise<unknown>) => void;
  /**
   * Enqueue a message to a named queue for async processing.
   *
   * When running in Workers for Platforms, the message is wrapped with
   * routing metadata (scriptName + handler) so the queue-consumer router
   * can dispatch it back to this user Worker's /__jobs endpoint.
   */
  enqueue: <T>(queueName: string, payload: T) => Promise<void>;
}

// ── WebSocket Handler ───────────────────────────────────────────────

/** Callbacks for WebSocket service lifecycle events */
export interface WebSocketHandler {
  /** Called when a message is received on the WebSocket */
  onMessage: (
    ctx: ServiceContext,
    ws: WebSocket,
    message: string | ArrayBuffer,
  ) => Promise<void>;
  /** Called when the WebSocket connection is closed */
  onClose?: (
    ctx: ServiceContext,
    ws: WebSocket,
    code: number,
    reason: string,
    wasClean: boolean,
  ) => Promise<void>;
  /** Called when a WebSocket error occurs */
  onError?: (
    ctx: ServiceContext,
    ws: WebSocket,
    error: unknown,
  ) => Promise<void>;
  /** Called once when the WebSocket connection is first accepted */
  onOpen?: (ctx: ServiceContext, ws: WebSocket) => Promise<void>;
}

// ── Service Definition ──────────────────────────────────────────────

/** A service definition combining handler + metadata */
export interface ServiceDefinition<
  TInput extends z.ZodType = z.ZodType,
  TOutput extends z.ZodType = z.ZodType,
> {
  inputSchema: TInput;
  outputSchema: TOutput;
  exposure: ServiceExposure;
  handler: (
    ctx: ServiceContext,
    input: z.infer<TInput>,
  ) => Promise<z.infer<TOutput>>;
  /** WebSocket lifecycle callbacks — required when transport is "websocket" */
  websocket?: WebSocketHandler;
}

// ── Module Configuration ────────────────────────────────────────────

/** Environment variable declaration */
export interface EnvDeclaration {
  name: string;
  type: "string" | "number" | "boolean" | "secret";
  description: string;
  required: boolean;
}

/** Dependency declaration */
export interface DependencyDeclaration {
  package: string;
  version: string;
}

/** Module configuration */
export interface ModuleConfig {
  name: string;
  description?: string;
  env: EnvDeclaration[];
  dependencies: DependencyDeclaration[];
  services: ServiceDefinition[];
}

// ── Error Types ─────────────────────────────────────────────────────

/** Structured validation error returned by the framework */
export class ValidationError extends Error {
  public readonly error = "VALIDATION_ERROR" as const;
  public readonly details: { field: string; message: string; code: string }[];

  constructor(
    message: string,
    details: { field: string; message: string; code: string }[],
  ) {
    super(message);
    this.name = "ValidationError";
    this.details = details;
  }
}

/** Typed service error that maps to HTTP status codes */
export class ServiceError extends Error {
  public readonly code: string;
  public readonly statusCode: number;
  public readonly details?: Record<string, unknown>;

  constructor(
    code: string,
    message: string,
    statusCode: number = 500,
    details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "ServiceError";
    this.code = code;
    this.statusCode = statusCode;
    this.details = details;
  }
}
