/**
 * Neutral building blocks (D34): file storage and model calls as plain interfaces, so tool code
 * never touches Cloudflare bindings and can run elsewhere. These are the Cloudflare-hosted
 * implementations (R2, Workers AI); a Node runtime supplies its own later (plan 4.6).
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

/**
 * Workers AI behind the neutral interface. `run` is the raw binding, kept so apps written
 * against it keep working; new code uses `generate` and `embed`.
 */
export type WorkersAiClient = AiClient & { run: Ai["run"] };

export function createWorkersAiClient(binding: Ai | undefined): WorkersAiClient {
  const ai = () => binding ?? notAvailable("ctx.ai", "AI");
  return {
    async generate(options) {
      const messages: AiMessage[] = [
        ...(options.system ? [{ role: "system" as const, content: options.system }] : []),
        ...(options.messages ?? []),
        ...(options.prompt ? [{ role: "user" as const, content: options.prompt }] : []),
      ];
      if (!messages.some((m) => m.role === "user")) throw new Error("ctx.ai.generate needs a prompt or messages");
      const out = (await (ai().run as (m: string, i: unknown) => Promise<unknown>)(options.model ?? DEFAULT_TEXT_MODEL, {
        messages,
        ...(options.maxTokens ? { max_tokens: options.maxTokens } : {}),
      })) as { response?: unknown };
      return { text: typeof out?.response === "string" ? out.response : JSON.stringify(out?.response ?? "") };
    },
    async embed(texts, options = {}) {
      if (texts.length === 0) return [];
      const out = (await (ai().run as (m: string, i: unknown) => Promise<unknown>)(options.model ?? DEFAULT_EMBEDDING_MODEL, {
        text: texts,
      })) as { data?: number[][] };
      return out?.data ?? [];
    },
    run: ((...args: Parameters<Ai["run"]>) => (ai().run as (...a: unknown[]) => unknown)(...args)) as Ai["run"],
  };
}
