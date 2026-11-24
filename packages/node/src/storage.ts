/**
 * ctx.storage on Node (D34): a folder on disk, or any S3-compatible bucket (AWS S3, R2, MinIO,
 * Backblaze B2, …). Same interface as the hosted R2 implementation.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { AwsClient } from 'aws4fetch';
import type { Storage, StorageBody, StoredFile, StoredObject } from '@buildee/framework';

/** Keys are relative paths: no empty segments, no `.` or `..`, no leading slash or backslash. */
export function checkKey(key: string): string {
	if (typeof key !== 'string' || key === '' || key.length > 1024) throw new Error('ctx.storage: a key is a non-empty path of at most 1024 characters');
	const parts = key.split('/');
	if (key.startsWith('/') || key.includes('\\') || key.includes('\0') || parts.some((p) => p === '' || p === '.' || p === '..')) {
		throw new Error(`ctx.storage: "${key}" isn't a valid key (use paths like invoices/2026/acme.pdf)`);
	}
	return key;
}

async function toBytes(body: StorageBody): Promise<Uint8Array> {
	if (typeof body === 'string') return new TextEncoder().encode(body);
	if (body instanceof ArrayBuffer) return new Uint8Array(body);
	if (ArrayBuffer.isView(body)) return new Uint8Array(body.buffer, body.byteOffset, body.byteLength);
	return new Uint8Array(await new Response(body as ReadableStream).arrayBuffer());
}

function fileFrom(meta: StoredObject, bytes: Uint8Array): StoredFile {
	const copy = () => bytes.slice().buffer as ArrayBuffer;
	return {
		...meta,
		text: async () => new TextDecoder().decode(bytes),
		arrayBuffer: async () => copy(),
		get body() {
			return new Response(copy()).body!;
		},
	};
}

function page(objects: StoredObject[], options: { prefix?: string; limit?: number; cursor?: string }) {
	const limit = Math.min(Math.max(Math.floor(options.limit ?? 1000), 1), 1000);
	const after = options.cursor ?? '';
	const matching = objects
		.filter((o) => o.key.startsWith(options.prefix ?? '') && o.key > after)
		.sort((a, b) => (a.key < b.key ? -1 : 1));
	const slice = matching.slice(0, limit);
	return { objects: slice, cursor: matching.length > limit ? slice[slice.length - 1].key : undefined };
}

// ── Disk ────────────────────────────────────────────────────────────

interface DiskMeta {
	contentType?: string;
	metadata: Record<string, string>;
	uploaded: string;
}

/** Files under `dir/objects`, their content type and metadata under `dir/meta`. */
export function createDiskStorage(dir: string): Storage {
	const root = path.resolve(dir);
	const objectPath = (key: string) => path.join(root, 'objects', ...checkKey(key).split('/'));
	const metaPath = (key: string) => path.join(root, 'meta', ...checkKey(key).split('/')) + '.json';

	async function readMeta(key: string, size: number): Promise<StoredObject> {
		let meta: DiskMeta = { metadata: {}, uploaded: new Date(0).toISOString() };
		try {
			meta = JSON.parse(await fs.readFile(metaPath(key), 'utf8')) as DiskMeta;
		} catch {
			// A file written by hand has no metadata
		}
		return { key, size, contentType: meta.contentType, metadata: meta.metadata ?? {}, uploaded: new Date(meta.uploaded) };
	}

	async function walk(base: string, rel = ''): Promise<string[]> {
		let entries: import('node:fs').Dirent[];
		try {
			entries = await fs.readdir(path.join(base, rel), { withFileTypes: true });
		} catch {
			return [];
		}
		const out: string[] = [];
		for (const e of entries) {
			const child = rel ? `${rel}/${e.name}` : e.name;
			if (e.isDirectory()) out.push(...(await walk(base, child)));
			else if (e.isFile()) out.push(child);
		}
		return out;
	}

	return {
		async put(key, body, options = {}) {
			const bytes = await toBytes(body);
			const file = objectPath(key);
			await fs.mkdir(path.dirname(file), { recursive: true });
			await fs.mkdir(path.dirname(metaPath(key)), { recursive: true });
			await fs.writeFile(file, bytes);
			const meta: DiskMeta = { contentType: options.contentType, metadata: options.metadata ?? {}, uploaded: new Date().toISOString() };
			await fs.writeFile(metaPath(key), JSON.stringify(meta));
			return { key, size: bytes.byteLength, contentType: meta.contentType, metadata: meta.metadata, uploaded: new Date(meta.uploaded) };
		},
		async get(key) {
			let bytes: Uint8Array;
			try {
				bytes = new Uint8Array(await fs.readFile(objectPath(key)));
			} catch (err) {
				if ((err as NodeJS.ErrnoException).code === 'ENOENT' || (err as NodeJS.ErrnoException).code === 'EISDIR') return null;
				throw err;
			}
			return fileFrom(await readMeta(key, bytes.byteLength), bytes);
		},
		async list(options = {}) {
			const keys = await walk(path.join(root, 'objects'));
			const all = await Promise.all(keys.map(async (k) => readMeta(k, (await fs.stat(objectPath(k))).size)));
			return page(all, options);
		},
		async delete(key) {
			await fs.rm(objectPath(key), { force: true });
			await fs.rm(metaPath(key), { force: true });
		},
	};
}

// ── S3 ──────────────────────────────────────────────────────────────

export interface S3Options {
	/** e.g. https://s3.us-east-1.amazonaws.com, https://<account>.r2.cloudflarestorage.com, http://localhost:9000 */
	endpoint: string;
	bucket: string;
	accessKeyId: string;
	secretAccessKey: string;
	/** Defaults to `auto` (R2) — set it for AWS. */
	region?: string;
	/** Fetch to use (tests). */
	fetch?: typeof fetch;
}

const META_PREFIX = 'x-amz-meta-';

function xmlValues(xml: string, tag: string): string[] {
	return [...xml.matchAll(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`, 'g'))].map((m) => m[1]);
}

const unescapeXml = (s: string) =>
	s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');

/** Path-style requests signed with SigV4 (aws4fetch). */
export function createS3Storage(options: S3Options): Storage {
	const client = new AwsClient({
		accessKeyId: options.accessKeyId,
		secretAccessKey: options.secretAccessKey,
		region: options.region ?? 'auto',
		service: 's3',
	});
	const doFetch = options.fetch ?? fetch;
	const base = `${options.endpoint.replace(/\/+$/, '')}/${encodeURIComponent(options.bucket)}`;
	const objectUrl = (key: string) => `${base}/${checkKey(key).split('/').map(encodeURIComponent).join('/')}`;
	const send = async (url: string, init: RequestInit = {}) => doFetch(await client.sign(url, init));

	const failed = async (res: Response, what: string) => new Error(`ctx.storage: ${what} failed (${res.status}): ${(await res.text()).slice(0, 200)}`);

	function metaFrom(key: string, headers: Headers): StoredObject {
		const metadata: Record<string, string> = {};
		headers.forEach((value, name) => {
			if (name.toLowerCase().startsWith(META_PREFIX)) metadata[name.slice(META_PREFIX.length)] = value;
		});
		const modified = headers.get('last-modified');
		return {
			key,
			size: Number(headers.get('content-length') ?? 0),
			contentType: headers.get('content-type') ?? undefined,
			metadata,
			uploaded: modified ? new Date(modified) : undefined,
		};
	}

	return {
		async put(key, body, opts = {}) {
			const bytes = await toBytes(body);
			const headers: Record<string, string> = {};
			if (opts.contentType) headers['content-type'] = opts.contentType;
			for (const [k, v] of Object.entries(opts.metadata ?? {})) headers[`${META_PREFIX}${k.toLowerCase()}`] = v;
			const res = await send(objectUrl(key), { method: 'PUT', headers, body: bytes });
			if (!res.ok) throw await failed(res, `put ${key}`);
			return { key, size: bytes.byteLength, contentType: opts.contentType, metadata: opts.metadata ?? {}, uploaded: new Date() };
		},
		async get(key) {
			const res = await send(objectUrl(key));
			if (res.status === 404) return null;
			if (!res.ok) throw await failed(res, `get ${key}`);
			const bytes = new Uint8Array(await res.arrayBuffer());
			return fileFrom({ ...metaFrom(key, res.headers), size: bytes.byteLength }, bytes);
		},
		async list(opts = {}) {
			const params = new URLSearchParams({ 'list-type': '2', 'max-keys': String(Math.min(Math.max(Math.floor(opts.limit ?? 1000), 1), 1000)) });
			if (opts.prefix) params.set('prefix', opts.prefix);
			if (opts.cursor) params.set('continuation-token', opts.cursor);
			const res = await send(`${base}?${params}`);
			if (!res.ok) throw await failed(res, 'list');
			const xml = await res.text();
			const objects = xmlValues(xml, 'Contents').map((c) => ({
				key: unescapeXml(xmlValues(c, 'Key')[0] ?? ''),
				size: Number(xmlValues(c, 'Size')[0] ?? 0),
				metadata: {},
				uploaded: xmlValues(c, 'LastModified')[0] ? new Date(xmlValues(c, 'LastModified')[0]) : undefined,
			}));
			const truncated = xmlValues(xml, 'IsTruncated')[0] === 'true';
			const next = xmlValues(xml, 'NextContinuationToken')[0];
			return { objects, cursor: truncated && next ? unescapeXml(next) : undefined };
		},
		async delete(key) {
			const res = await send(objectUrl(key), { method: 'DELETE' });
			if (!res.ok && res.status !== 404) throw await failed(res, `delete ${key}`);
		},
	};
}
