/**
 * ctx.vectors on Node: pgvector comes from the framework (it works on Postgres and on PGlite with
 * the vector extension); this is the in-memory index for small apps and tests.
 */
import type { VectorMatch, Vectors } from '@builduo/framework';

function cosine(a: number[], b: number[]): number {
	if (a.length !== b.length) throw new Error(`ctx.vectors: vectors have different lengths (${a.length} and ${b.length})`);
	let dot = 0;
	let na = 0;
	let nb = 0;
	for (let i = 0; i < a.length; i++) {
		dot += a[i] * b[i];
		na += a[i] * a[i];
		nb += b[i] * b[i];
	}
	return na === 0 || nb === 0 ? 0 : dot / Math.sqrt(na * nb);
}

function check(vector: number[]) {
	if (!Array.isArray(vector) || vector.length === 0 || !vector.every((v) => Number.isFinite(v))) {
		throw new Error('ctx.vectors: a vector is a non-empty array of finite numbers');
	}
}

/** Whether `metadata` contains every key/value of `filter` (like jsonb `@>` for flat values). */
function contains(metadata: Record<string, unknown>, filter: Record<string, unknown>): boolean {
	return Object.entries(filter).every(([k, v]) => JSON.stringify(metadata[k]) === JSON.stringify(v));
}

/** One shared store per process; `forNamespace` gives each request its default namespace. */
export function createMemoryVectorStore() {
	const spaces = new Map<string, Map<string, { vector: number[]; metadata: Record<string, unknown> }>>();
	const space = (ns: string) => {
		let s = spaces.get(ns);
		if (!s) spaces.set(ns, (s = new Map()));
		return s;
	};
	return {
		forNamespace(defaultNamespace: string): Vectors {
			return {
				async upsert(items, options = {}) {
					const s = space(options.namespace ?? defaultNamespace);
					for (const item of items) {
						check(item.vector);
						s.set(item.id, { vector: [...item.vector], metadata: { ...(item.metadata ?? {}) } });
					}
				},
				async query(vector, options = {}) {
					check(vector);
					const topK = Math.min(Math.max(Math.floor(options.topK ?? 5), 1), 100);
					const matches: VectorMatch[] = [];
					for (const [id, item] of space(options.namespace ?? defaultNamespace)) {
						if (options.filter && !contains(item.metadata, options.filter)) continue;
						matches.push({ id, score: cosine(vector, item.vector), metadata: item.metadata });
					}
					return matches.sort((a, b) => b.score - a.score).slice(0, topK);
				},
				async delete(ids, options = {}) {
					const s = space(options.namespace ?? defaultNamespace);
					for (const id of ids) s.delete(id);
				},
			};
		},
	};
}
