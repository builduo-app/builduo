import { sql } from "drizzle-orm";
import type { PostgresClient } from "./database.js";

/**
 * Neutral building blocks (D34): file storage and model calls as plain interfaces, so tool code
 * never touches Cloudflare bindings and can run elsewhere. These are the Cloudflare-hosted
 * implementations (R2, Workers AI); `@builduo/node` supplies its own (plan 4.6, platform.ts).
 */

// ── ctx.storage ─────────────────────────────────────────────────────

export type StorageBody = string | ArrayBuffer | ArrayBufferView | ReadableStream;

export interface StoredObject {
  key: string;
  size: number;
  contentType?: string;
  metadata: Record<string, string>;
  uploaded?: Date;
}

export interface StoredFile extends StoredObject {
  text(): Promise<string>;
  arrayBuffer(): Promise<ArrayBuffer>;
  body: ReadableStream;
}

/** S3-style file storage. Keys are paths like `invoices/2026/acme.pdf`. */
export interface Storage {
  put(key: string, body: StorageBody, options?: { contentType?: string; metadata?: Record<string, string> }): Promise<StoredObject>;
  /** The file, or null when there is none at `key`. */
  get(key: string): Promise<StoredFile | null>;
  list(options?: { prefix?: string; limit?: number; cursor?: string }): Promise<{ objects: StoredObject[]; cursor?: string }>;
  delete(key: string): Promise<void>;
}

function notAvailable(what: string, binding: string): never {
  throw new Error(`${what} isn't available: the app has no ${binding} binding in wrangler.jsonc`);
}

export function createR2Storage(bucket: R2Bucket | undefined): Storage {
  const b = () => bucket ?? notAvailable("ctx.storage", "R2_BUCKET");
  const meta = (o: R2Object): StoredObject => ({
    key: o.key,
    size: o.size,
    contentType: o.httpMetadata?.contentType,
    metadata: o.customMetadata ?? {},
    uploaded: o.uploaded,
  });
  return {
    async put(key, body, options = {}) {
      const o = await b().put(key, body as ArrayBuffer | string | ReadableStream, {
        httpMetadata: options.contentType ? { contentType: options.contentType } : undefined,
        customMetadata: options.metadata,
      });
      return meta(o!);
    },
    async get(key) {
      const o = await b().get(key);
      if (!o) return null;
      return { ...meta(o), body: o.body, text: () => o.text(), arrayBuffer: () => o.arrayBuffer() };
    },
    async list(options = {}) {
      const res = await b().list({ prefix: options.prefix, limit: options.limit, cursor: options.cursor });
      return { objects: res.objects.map(meta), cursor: res.truncated ? res.cursor : undefined };
    },
    async delete(key) {
      await b().delete(key);
    },
  };
}

// ── ctx.ai ──────────────────────────────────────────────────────────

export interface AiMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

export interface GenerateOptions {
  /** A single prompt, or a conversation in `messages`. */
  prompt?: string;
  messages?: AiMessage[];
  system?: string;
  /** Provider model id; a sensible default is used when omitted. */
  model?: string;
  maxTokens?: number;
}

/** Provider-neutral model calls. */
export interface AiClient {
  generate(options: GenerateOptions): Promise<{ text: string }>;
  /** One vector per input text. */
  embed(texts: string[], options?: { model?: string }): Promise<number[][]>;
}

export const DEFAULT_TEXT_MODEL = "@cf/meta/llama-3.1-8b-instruct";
export const DEFAULT_EMBEDDING_MODEL = "@cf/baai/bge-base-en-v1.5";

/** Workers AI behind the neutral interface. */
export function createWorkersAiClient(binding: Ai | undefined): AiClient {
  const ai = () => binding ?? notAvailable("ctx.ai", "AI");
  const run = (model: string, input: unknown) => (ai().run as (m: string, i: unknown) => Promise<unknown>)(model, input);
  return {
    async generate(options) {
      const messages: AiMessage[] = [
        ...(options.system ? [{ role: "system" as const, content: options.system }] : []),
        ...(options.messages ?? []),
        ...(options.prompt ? [{ role: "user" as const, content: options.prompt }] : []),
      ];
      if (!messages.some((m) => m.role === "user")) throw new Error("ctx.ai.generate needs a prompt or messages");
      const out = (await run(options.model ?? DEFAULT_TEXT_MODEL, {
        messages,
        ...(options.maxTokens ? { max_tokens: options.maxTokens } : {}),
      })) as { response?: unknown };
      return { text: typeof out?.response === "string" ? out.response : JSON.stringify(out?.response ?? "") };
    },
    async embed(texts, options = {}) {
      if (texts.length === 0) return [];
      const out = (await run(options.model ?? DEFAULT_EMBEDDING_MODEL, { text: texts })) as { data?: number[][] };
      return out?.data ?? [];
    },
  };
}

// ── ctx.vectors ─────────────────────────────────────────────────────

export interface VectorItem {
  id: string;
  vector: number[];
  metadata?: Record<string, unknown>;
}

export interface VectorMatch {
  id: string;
  /** Cosine similarity, 1 = same direction. */
  score: number;
  metadata: Record<string, unknown>;
}

/**
 * Vector search (D35: pgvector in the app's Postgres). Items live in a namespace, by default
 * the caller's tenant; pass `namespace` to separate collections or people.
 */
export interface Vectors {
  upsert(items: VectorItem[], options?: { namespace?: string }): Promise<void>;
  /** The `topK` nearest items (default 5), optionally only those whose metadata contains `filter`. */
  query(vector: number[], options?: { topK?: number; namespace?: string; filter?: Record<string, unknown> }): Promise<VectorMatch[]>;
  delete(ids: string[], options?: { namespace?: string }): Promise<void>;
}

/** ctx.vectors in an app on D1 (types.ts): vector search needs Postgres with pgvector. */
export interface VectorsUnavailable {
  readonly "ctx.vectors needs Postgres (pgvector): it isn't available in an app on D1": never;
}

/** Thrown when an app on D1 calls ctx.vectors anyway (e.g. from untyped code). */
export class VectorsUnavailableError extends Error {
  readonly code = "VECTORS_UNAVAILABLE";
  constructor() {
    super("ctx.vectors needs Postgres (pgvector), and this app's database is Cloudflare D1. Store vectors in a Postgres database, or search another way.");
    this.name = "VectorsUnavailableError";
  }
}

/** ctx.vectors on D1: every call throws VectorsUnavailableError. */
export function unavailableVectors(): Vectors {
  const fail = async (): Promise<never> => {
    throw new VectorsUnavailableError();
  };
  return { upsert: fail, query: fail, delete: fail };
}

/** The table ctx.vectors keeps in the app's database (created on first use). */
export const VECTORS_TABLE = "buildee_vectors";

function vectorLiteral(vector: number[]): string {
  if (!Array.isArray(vector) || vector.length === 0 || !vector.every((v) => Number.isFinite(v))) {
    throw new Error("ctx.vectors: a vector is a non-empty array of finite numbers");
  }
  return `[${vector.join(",")}]`;
}

/**
 * pgvector over the app's Drizzle client. `getDb` is ctx.db's getter, so an app without a
 * database gets the same "how to get one" error (and Builduo provisions one when tools use
 * ctx.vectors).
 */
export function createPgVectors(getDb: () => PostgresClient, defaultNamespace: string): Vectors {
  let ready: Promise<unknown> | null = null;
  const db = async () => {
    const client = getDb();
    ready ??= (async () => {
      await client.execute(sql`CREATE EXTENSION IF NOT EXISTS vector`);
      await client.execute(
        sql.raw(
          `CREATE TABLE IF NOT EXISTS ${VECTORS_TABLE} (namespace text NOT NULL, id text NOT NULL, embedding vector NOT NULL, metadata jsonb NOT NULL DEFAULT '{}'::jsonb, updated_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY (namespace, id))`,
        ),
      );
    })().catch((err) => {
      ready = null;
      throw err;
    });
    await ready;
    return client;
  };
  const table = sql.raw(VECTORS_TABLE);
  return {
    async upsert(items, options = {}) {
      if (items.length === 0) return;
      const client = await db();
      const ns = options.namespace ?? defaultNamespace;
      for (const item of items) {
        await client.execute(sql`
          INSERT INTO ${table} (namespace, id, embedding, metadata, updated_at)
          VALUES (${ns}, ${item.id}, ${vectorLiteral(item.vector)}::vector, ${JSON.stringify(item.metadata ?? {})}::jsonb, now())
          ON CONFLICT (namespace, id) DO UPDATE SET embedding = EXCLUDED.embedding, metadata = EXCLUDED.metadata, updated_at = now()`);
      }
    },
    async query(vector, options = {}) {
      const client = await db();
      const ns = options.namespace ?? defaultNamespace;
      const topK = Math.min(Math.max(Math.floor(options.topK ?? 5), 1), 100);
      const v = vectorLiteral(vector);
      const filter = options.filter ? sql` AND metadata @> ${JSON.stringify(options.filter)}::jsonb` : sql``;
      const result = (await client.execute(sql`
        SELECT id, metadata, 1 - (embedding <=> ${v}::vector) AS score FROM ${table}
        WHERE namespace = ${ns}${filter}
        ORDER BY embedding <=> ${v}::vector LIMIT ${topK}`)) as unknown;
      // postgres-js returns the rows; other Postgres drivers (PGlite, node-postgres) wrap them
      type Row = { id: string; metadata: Record<string, unknown>; score: number | string };
      const rows = (Array.isArray(result) ? result : ((result as { rows?: Row[] })?.rows ?? [])) as Row[];
      return [...rows].map((r) => ({ id: r.id, score: Number(r.score), metadata: r.metadata ?? {} }));
    },
    async delete(ids, options = {}) {
      if (ids.length === 0) return;
      const client = await db();
      const ns = options.namespace ?? defaultNamespace;
      for (const id of ids) {
        await client.execute(sql`DELETE FROM ${table} WHERE namespace = ${ns} AND id = ${id}`);
      }
    },
  };
}
