/**
 * Runs a Builduo app's worker entry (`export default { fetch, queue, scheduled }`) on Node, with
 * Node building blocks behind ctx (D34, plan 4.6). The app is unchanged: the same gateway header
 * contract in front (the open-source gateway, or any proxy that signs it), the same tools.
 */
import {
	createPgVectors,
	PLATFORM_ENV_KEY,
	type AiClient,
	type BuilduoPlatform,
	type ConnectionsBackend,
	type Notify,
	type Storage,
} from '@builduo/framework';
import { createAiClient, unconfiguredAi, type AiOptions } from './ai.js';
import { openDatabase, type OpenDatabase } from './database.js';
import { createDiskStorage, createS3Storage, type S3Options } from './storage.js';
import { createMemoryVectorStore } from './vectors.js';

/** What a Builduo app's src/index.ts exports. */
export interface WorkerEntry {
	fetch(request: Request, env: any, ctx: any): Response | Promise<Response>;
	queue?(batch: any, env: any, ctx: any): Promise<void>;
	scheduled?(controller: any, env: any, ctx: any): Promise<void>;
}

export interface NodeAppOptions {
	/** The app's settings and secrets (BUILDUO_GATEWAY_SECRET, your tools' secrets, …). */
	env?: Record<string, string | undefined>;
	/** postgres://…, pglite:./folder or pglite:memory. No database when omitted. */
	database?: string;
	/** A folder (`{ dir }`), an S3 bucket, or your own Storage. Defaults to ./.builduo/storage. */
	storage?: Storage | { dir: string } | S3Options;
	/** A provider (`{ provider: "openai" | "anthropic", … }`) or your own AiClient. */
	ai?: AiClient | AiOptions;
	/** pgvector in the database (default when there is one) or an in-memory index. */
	vectors?: 'pgvector' | 'memory';
	/** ctx.notify for a self-hosted app (it isn't connected to Builduo). */
	notify?: Notify;
	/** ctx.connections: the credential broker connected services are called through (any backend). */
	connections?: ConnectionsBackend;
	/** Attempts per job before it is dropped (default 3). */
	jobAttempts?: number;
	/** Called when a job fails for good. */
	onJobFailed?(queue: string, payload: unknown, error: unknown): void;
}

export interface NodeApp {
	/** Handle one HTTP request. */
	fetch(request: Request): Promise<Response>;
	/** Run the app's cron handler as if `cron` fired. */
	runScheduled(cron: string): Promise<void>;
	/** Resolves once background work (waitUntil, queued jobs) has finished. */
	idle(): Promise<void>;
	close(): Promise<void>;
	database: OpenDatabase | null;
}

function isStorage(value: unknown): value is Storage {
	return !!value && typeof (value as Storage).put === 'function' && typeof (value as Storage).get === 'function';
}

function isAiClient(value: unknown): value is AiClient {
	return !!value && typeof (value as AiClient).generate === 'function';
}

export async function createNodeApp(worker: WorkerEntry, options: NodeAppOptions = {}): Promise<NodeApp> {
	const database = options.database ? await openDatabase(options.database) : null;
	const storage = isStorage(options.storage)
		? options.storage
		: options.storage && 'bucket' in options.storage
			? createS3Storage(options.storage)
			: createDiskStorage(options.storage && 'dir' in options.storage ? options.storage.dir : './.builduo/storage');
	const ai = isAiClient(options.ai) ? options.ai : options.ai ? createAiClient(options.ai) : unconfiguredAi;
	const memoryVectors = createMemoryVectorStore();
	const useMemoryVectors = options.vectors === 'memory' || (options.vectors !== 'pgvector' && !database);

	const pending = new Set<Promise<unknown>>();
	const track = (p: Promise<unknown>) => {
		const tracked = p.catch((err) => console.error('[builduo-node] background work failed:', err)).finally(() => pending.delete(tracked));
		pending.add(tracked);
	};
	const execCtx = { waitUntil: (p: Promise<unknown>) => track(Promise.resolve(p)), passThroughOnException() {}, props: {} };

	const attempts = Math.max(1, options.jobAttempts ?? 3);
	async function runJob(queue: string, payload: unknown) {
		let lastError: unknown = new Error('the job asked to be retried every time');
		for (let attempt = 1; attempt <= attempts; attempt++) {
			let retry = false;
			const message = {
				id: crypto.randomUUID(),
				timestamp: new Date(),
				attempts: attempt,
				body: { handler: queue, payload },
				ack() {},
				retry() {
					retry = true;
				},
			};
			const batch = { queue, messages: [message], ackAll() {}, retryAll() { retry = true; } };
			try {
				await worker.queue!(batch, env, execCtx);
			} catch (err) {
				retry = true;
				lastError = err;
			}
			if (!retry) return;
			if (attempt === attempts) {
				options.onJobFailed?.(queue, payload, lastError);
				console.error(`[builduo-node] job "${queue}" failed ${attempts} times; dropped`);
				return;
			}
			await new Promise((r) => setTimeout(r, 200 * attempt));
		}
	}

	const platform: BuilduoPlatform = {
		db: () => database?.db ?? null,
		storage,
		ai,
		vectors: (getDb, namespace) => (useMemoryVectors ? memoryVectors.forNamespace(namespace) : createPgVectors(getDb, namespace)),
		async enqueue(queue, payload) {
			if (!worker.queue) throw new Error("ctx.enqueue: this app's entry exports no queue handler");
			// In process, after the current request: like a queue, the caller doesn't wait for the job
			track(new Promise((resolve) => setImmediate(resolve)).then(() => runJob(queue, payload)));
		},
		...(options.notify ? { notify: options.notify } : {}),
		...(options.connections ? { connections: options.connections } : {}),
	};

	const env: Record<string, unknown> = { ...options.env, [PLATFORM_ENV_KEY]: platform };
	// The database is the runtime's; a DATABASE_URL in the env would only confuse the framework
	delete env.DATABASE_URL;

	return {
		database,
		async fetch(request) {
			return worker.fetch(request, env, execCtx);
		},
		async runScheduled(cron) {
			if (!worker.scheduled) throw new Error("this app's entry exports no scheduled handler");
			await worker.scheduled({ cron, scheduledTime: Date.now(), noRetry() {} }, env, execCtx);
		},
		async idle() {
			while (pending.size) await Promise.all([...pending]);
		},
		async close() {
			while (pending.size) await Promise.all([...pending]);
			await database?.close();
		},
	};
}
