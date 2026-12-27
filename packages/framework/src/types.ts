import "./globals.js";
import type { Notify } from "./notify.js";
import { z } from "zod";
import type { AppDatabase, DrizzleClient } from "./database.js";
import type { AuthUser } from "./auth.js";
import type { IntegrationsClient } from "./integrations.js";
import type { Connections } from "./connections.js";
import type { AiClient, Storage, Vectors, VectorsUnavailable } from "./building-blocks.js";

// ── Transport & HTTP ────────────────────────────────────────────────

/** Transport type for service exposure */
export type TransportType = "http";

/** HTTP methods for API endpoints */
export type HttpMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

/** Content type for API request bodies */
export type ApiContentType = "json" | "multipart";

/**
 * Hints that tell a client how careful to be with a tool, as in the MCP specification. Claude's
 * directory needs a title and the hint that applies; ChatGPT's needs the first three spelled out.
 */
export interface ToolAnnotations {
  /** It changes nothing. */
  readOnlyHint?: boolean;
  /** It may overwrite or delete something, rather than only add. */
  destructiveHint?: boolean;
  /** It reaches beyond the app's own data, such as the public internet. */
  openWorldHint?: boolean;
  /** Calling it again with the same input changes nothing more. */
  idempotentHint?: boolean;
}

// ── Service Exposure (the "decorator") ──────────────────────────────

/** Service exposure configuration */
export interface ServiceExposure {
  /**
   * Expose as an HTTP route under /api (D39). Set by `tool({ route })` and `route()`, not by hand.
   * `path` is written without /api (`/invoices/{id}`); the framework serves it at `/api/invoices/{id}`.
   */
  http?: {
    /** The tool's name for a tool's route, else the route's own name (the OpenAPI operationId source). */
    name: string;
    method: HttpMethod;
    path: string;
    description: string;
    /** No sign-in (webhooks). Only on `route()`: a tool is always called signed in. */
    public?: boolean;
    /** Scopes an HTTP-only route needs; a tool's route uses `mcp.scopes`. */
    scopes?: string[];
    /** Body content type — defaults to "json". Use "multipart" for file uploads. */
    contentType?: ApiContentType;
  };
  /** Expose as MCP tool */
  mcp?: {
    name: string;
    description: string;
    /** Name people see in clients and directories, e.g. "Add invoice" */
    title?: string;
    /** What the tool does to its surroundings (MCP tool annotations) */
    annotations?: ToolAnnotations;
    /** The service's outputSchema is advertised to clients and the result sent as structured content. */
    structuredOutput?: boolean;
    /** Scopes a caller needs (stored now; the gateway enforces them in a later phase). */
    scopes?: string[];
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
  /**
   * The app's database (Drizzle): Postgres, or Cloudflare D1 when the app declares it (Register,
   * self-hosted only). Reading it in an app without a database throws an error saying how to get
   * one: Builduo adds a database on deploy when the tools use `ctx.db`.
   */
  db: DrizzleClient;
  /**
   * Secrets set for this app in the Builduo dashboard or with `builduo secrets set NAME`.
   * Declare them in `defineTools([...], { secrets: { NAME: "what it is" } })`.
   */
  secrets: Secrets;
  /** File storage: `put`, `get`, `list`, `delete` by key. Use this, not the raw bucket. */
  storage: Storage;
  /** Model calls from any provider: `generate({ prompt })` and `embed(texts)`. */
  ai: AiClient;
  /**
   * Vector search (pgvector in the app's database): `upsert`, `query`, `delete`. Needs ctx.db on
   * Postgres: unavailable in an app on D1.
   */
  vectors: AppDatabase extends "d1" ? VectorsUnavailable : Vectors;
  /**
   * @deprecated Raw R2 binding, kept only so apps written against it still build. Use
   * `ctx.storage`; this goes away in a later 0.x release.
   */
  r2: R2Bucket;
  /**
   * @deprecated Raw Cloudflare bindings, kept only so apps written against them still build. Use
   * the building blocks (`ctx.storage`, `ctx.ai`, `ctx.vectors`, `ctx.secrets`); this goes away in a
   * later 0.x release.
   */
  env: CloudflareBindings;
  /**
   * Who is calling. For MCP tools this is the person using the tool from Claude/ChatGPT, as
   * vouched for by the Builduo gateway: `id` is their pairwise id in this app (D4). Undefined
   * for cron and queue runs.
   */
  user?: AuthUser;
  /**
   * The data scope for this request (D5). Key stored data by `tenant.id` (and `user.id` when
   * data is per person). For now the tenant is the app itself.
   */
  tenant?: { id: string };
  /** The raw incoming Request — available when the service is invoked via HTTP */
  request?: Request;
  /**
   * OpenConnector client for the accounts connected to this project in Builduo (D29). Tools act
   * through the project's connected accounts whoever calls them, except for services the
   * project's editors set to "each user's own account": those act as the caller's own linked
   * account (a call fails with code `account_not_linked` and a link URL when they have none).
   * Undefined when the project has no connected accounts.
   */
  oomol?: IntegrationsClient;
  /**
   * Call a connected service's own API through an account connected to this app, without its
   * credentials: `ctx.connections.service("github").get("/user/repos")`. Paths are the
   * provider's API paths. Which account a call uses (the project's, or the caller's own) is set
   * by the app's editors; a call throws ConnectionError (code `account_not_linked` with a
   * `linkUrl`, `not_connected`, `reconnect_needed`, `rate_limited`, `invalid_request`,
   * `unavailable`) when the broker can't make it, and returns the provider's answer otherwise.
   * Prefer this over `ctx.oomol`. Undefined when the app has no connected accounts.
   */
  connections?: Connections;
  /**
   * Notify a person who uses this app through Builduo (no mail or Slack credentials needed).
   * Pass `ctx.user` (in a scheduled run that is the person who scheduled it) and a message:
   * `await ctx.notify(ctx.user, "2 invoices are overdue")`. It goes by email, or by Slack when
   * the person chose Slack. Pass `{ channel: "ops" }` instead of a person to post to a team
   * channel the project's editors set up in Builduo (a Slack channel or a webhook).
   * Rate-limited per app; throws NotifyError when Builduo refuses (unknown person or channel,
   * no longer allowed, limit reached).
   */
  notify: Notify;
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

/** Read-only access to the app's secrets. */
export interface Secrets {
  /** The value, or undefined when it isn't set. */
  get(name: string): string | undefined;
  /** The value; throws a message saying where to set it when it's missing. */
  require(name: string): string;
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
