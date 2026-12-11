/**
 * @builduo/node: run a Builduo app on Node instead of Cloudflare Workers (D34).
 *
 *   ctx.db       Postgres, or PGlite in a local folder (no server)
 *   ctx.storage  a folder on disk, or any S3-compatible bucket
 *   ctx.ai       any OpenAI-compatible API, or Anthropic
 *   ctx.vectors  pgvector, or an in-memory index for small apps
 *   ctx.enqueue  an in-process queue
 *
 * The app stays behind a gateway that signs who is calling (@builduo/gateway, or any proxy that
 * signs the same headers); it never handles OAuth itself.
 */
export { createNodeApp } from './runtime.js';
export type { NodeApp, NodeAppOptions, WorkerEntry } from './runtime.js';
export { serve, optionsFromEnv } from './serve.js';
export type { ServeOptions } from './serve.js';
export { openDatabase, databaseKind } from './database.js';
export type { OpenDatabase } from './database.js';
export { createDiskStorage, createS3Storage, checkKey } from './storage.js';
export type { S3Options } from './storage.js';
export {
	createAiClient,
	createOpenAiCompatibleClient,
	createAnthropicClient,
	DEFAULT_OPENAI_MODEL,
	DEFAULT_OPENAI_EMBEDDING_MODEL,
	DEFAULT_ANTHROPIC_MODEL,
} from './ai.js';
export type { AiOptions, OpenAiCompatibleOptions, AnthropicOptions, AnthropicLike } from './ai.js';
export { createMemoryVectorStore } from './vectors.js';
