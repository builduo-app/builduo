/**
 * An HTTP server for a Buildee app on Node, configured from env vars (the `buildee-node` command).
 *
 *   DATABASE_URL            postgres://… or pglite:./folder (no database when unset)
 *   STORAGE_DIR             where ctx.storage keeps files (default ./.buildee/storage), or
 *   S3_ENDPOINT, S3_BUCKET, S3_ACCESS_KEY_ID, S3_SECRET_ACCESS_KEY, S3_REGION   any S3 bucket
 *   AI_PROVIDER             openai (any OpenAI-compatible API) or anthropic
 *   AI_BASE_URL, AI_API_KEY, AI_MODEL, AI_EMBEDDING_MODEL
 *   AI_EMBEDDINGS_BASE_URL, AI_EMBEDDINGS_API_KEY   embeddings with AI_PROVIDER=anthropic
 *   VECTORS                 pgvector (default with a database) or memory
 *   BUILDUO_GATEWAY_SECRET  the secret shared with the gateway in front (required for /mcp)
 *
 * Every variable is also in the app's env, so `ctx.secrets` reads your tools' secrets from it.
 */
import { serve as honoServe } from '@hono/node-server';
import type { AiOptions } from './ai.js';
import { createNodeApp, type NodeApp, type NodeAppOptions, type WorkerEntry } from './runtime.js';

/** NodeAppOptions from env vars (see above). */
export function optionsFromEnv(env: Record<string, string | undefined> = process.env): NodeAppOptions {
	const s3 = env.S3_BUCKET
		? {
				endpoint: env.S3_ENDPOINT ?? `https://s3.${env.S3_REGION ?? 'us-east-1'}.amazonaws.com`,
				bucket: env.S3_BUCKET,
				accessKeyId: env.S3_ACCESS_KEY_ID ?? '',
				secretAccessKey: env.S3_SECRET_ACCESS_KEY ?? '',
				region: env.S3_REGION,
			}
		: null;
	let ai: AiOptions | undefined;
	if (env.AI_PROVIDER === 'openai') {
		ai = { provider: 'openai', baseUrl: env.AI_BASE_URL, apiKey: env.AI_API_KEY, model: env.AI_MODEL, embeddingModel: env.AI_EMBEDDING_MODEL };
	} else if (env.AI_PROVIDER === 'anthropic') {
		ai = {
			provider: 'anthropic',
			baseUrl: env.AI_BASE_URL,
			apiKey: env.AI_API_KEY,
			model: env.AI_MODEL,
			...(env.AI_EMBEDDINGS_BASE_URL
				? { embeddings: { baseUrl: env.AI_EMBEDDINGS_BASE_URL, apiKey: env.AI_EMBEDDINGS_API_KEY, embeddingModel: env.AI_EMBEDDING_MODEL } }
				: {}),
		};
	} else if (env.AI_PROVIDER) {
		throw new Error(`AI_PROVIDER must be openai or anthropic (got "${env.AI_PROVIDER}")`);
	}
	const vectors = env.VECTORS === 'memory' || env.VECTORS === 'pgvector' ? env.VECTORS : undefined;
	return {
		env: { ...env },
		database: env.DATABASE_URL || undefined,
		storage: s3 ?? { dir: env.STORAGE_DIR || './.buildee/storage' },
		ai,
		vectors,
	};
}

export interface ServeOptions extends NodeAppOptions {
	port?: number;
	hostname?: string;
}

/** Start an HTTP server for the app. Resolves once it is listening. */
export async function serve(worker: WorkerEntry, options: ServeOptions = {}): Promise<{ app: NodeApp; url: string; close(): Promise<void> }> {
	const app = await createNodeApp(worker, options);
	const hostname = options.hostname ?? '127.0.0.1';
	return new Promise((resolve) => {
		const server = honoServe({ fetch: (req) => app.fetch(req), port: options.port ?? 8788, hostname }, (info) => {
			resolve({
				app,
				url: `http://${hostname}:${info.port}`,
				close: () => new Promise<void>((done) => server.close(() => done())).then(() => app.close()),
			});
		});
	});
}
