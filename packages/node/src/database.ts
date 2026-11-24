/**
 * ctx.db on Node (D34, D35): Drizzle on a Postgres server, or on PGlite — Postgres compiled to
 * WebAssembly, kept in a local folder, no server to run. Both speak the Postgres dialect, so an
 * app's pg-core schema runs unchanged on either; PGlite also has pgvector for ctx.vectors.
 *
 *   postgres://user:pass@host/db     a Postgres server (Neon, RDS, a local one, …)
 *   pglite:./data/db                 a PGlite database in that folder
 *   pglite:memory                    an in-memory PGlite database (tests)
 */
import type { DrizzleClient } from '@buildee/framework';

export interface OpenDatabase {
	db: DrizzleClient;
	kind: 'postgres' | 'pglite';
	close(): Promise<void>;
}

export function databaseKind(url: string): 'postgres' | 'pglite' {
	if (/^postgres(ql)?:\/\//i.test(url)) return 'postgres';
	if (/^pglite:/i.test(url)) return 'pglite';
	throw new Error(`DATABASE_URL must start with postgres://, postgresql:// or pglite: (got "${url.split(':')[0]}:")`);
}

export async function openDatabase(url: string): Promise<OpenDatabase> {
	if (databaseKind(url) === 'postgres') {
		const { default: postgres } = await import('postgres');
		const { drizzle } = await import('drizzle-orm/postgres-js');
		// One pool for the process (a Worker opens one per request; a server shouldn't)
		const client = postgres(url, { max: 10, onnotice: () => {} });
		return { db: drizzle(client) as unknown as DrizzleClient, kind: 'postgres', close: () => client.end({ timeout: 5 }) };
	}
	const { PGlite } = await import('@electric-sql/pglite');
	const { vector } = await import('@electric-sql/pglite/vector');
	const { drizzle } = await import('drizzle-orm/pglite');
	const location = url.slice('pglite:'.length);
	const client = location === 'memory' || location === '' ? new PGlite({ extensions: { vector } }) : new PGlite(location, { extensions: { vector } });
	await client.waitReady;
	// Drizzle's pglite and postgres-js clients share the pg-core query builder ctx.db exposes
	return { db: drizzle({ client }) as unknown as DrizzleClient, kind: 'pglite', close: () => client.close() };
}
