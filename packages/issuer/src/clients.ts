/**
 * OAuth clients (public, PKCE only): registered through open dynamic client registration
 * (RFC 7591, marked unverified) or identified by a Client ID Metadata Document URL (fetched and
 * cached for a day, with the same rules as Builduo's ClientMetadataService).
 */
import { isLoopbackHost, randomToken } from './util.js';

export interface Client {
	id: string;
	kind: 'dcr' | 'cimd';
	name: string | null;
	redirectUris: string[];
}

export type MetadataFetch = (url: string, init: RequestInit) => Promise<Response>;

const CIMD_CACHE_S = 24 * 3600;
const CIMD_MAX_BYTES = 64 * 1024;
const CIMD_TIMEOUT_MS = 5000;
/** Registered clients unused for this long are deleted. */
export const DCR_IDLE_S = 30 * 24 * 3600;
const MAX_REDIRECT_URIS = 20;

const BLOCKED_SCHEMES = new Set(['javascript:', 'data:', 'file:', 'vbscript:', 'blob:', 'about:']);

/** Why a redirect URI can't be registered, or null when it can. */
export function redirectUriProblem(uri: unknown): string | null {
	if (typeof uri !== 'string' || !uri) return 'redirect_uri must be a string';
	let u: URL;
	try {
		u = new URL(uri);
	} catch {
		return `redirect_uri "${uri}" is not a URL`;
	}
	if (u.hash) return `redirect_uri "${uri}" has a fragment`;
	if (u.protocol === 'https:') return null;
	if (u.protocol === 'http:') return isLoopbackHost(u.hostname) ? null : `redirect_uri "${uri}" uses plain http on a non-loopback host`;
	if (BLOCKED_SCHEMES.has(u.protocol) || !/^[a-z][a-z0-9+.-]*:$/.test(u.protocol)) return `redirect_uri "${uri}" uses a scheme that isn't allowed`;
	return null; // a native app's custom scheme
}

/**
 * Whether `requested` matches one of the client's redirect URIs: exactly, except that a loopback
 * http URI matches on any port (RFC 8252 §7.3).
 */
export function redirectMatches(registered: string[], requested: string): boolean {
	if (registered.includes(requested)) return true;
	let r: URL;
	try {
		r = new URL(requested);
	} catch {
		return false;
	}
	if (r.protocol !== 'http:' || !isLoopbackHost(r.hostname)) return false;
	const portless = (u: URL) => `${u.protocol}//${u.hostname}${u.pathname}${u.search}`;
	return registered.some((uri) => {
		try {
			const u = new URL(uri);
			return u.protocol === 'http:' && isLoopbackHost(u.hostname) && portless(u) === portless(r);
		} catch {
			return false;
		}
	});
}

/** A client_id that is a metadata document URL: https, a host, a path, no fragment or credentials. */
export function isMetadataUrl(clientId: string): boolean {
	let url: URL;
	try {
		url = new URL(clientId);
	} catch {
		return false;
	}
	return url.protocol === 'https:' && url.pathname.length > 1 && !url.hash && !url.username && !url.password;
}

/** Hosts the issuer refuses to fetch from: its own network, loopback, IP literals. */
function isPublicHost(host: string): boolean {
	const h = host.toLowerCase().replace(/^\[|\]$/g, '');
	if (h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.internal') || h.endsWith('.local')) return false;
	if (/^\d+\.\d+\.\d+\.\d+$/.test(h) || h.includes(':')) return false;
	return h.includes('.');
}

export class RegistrationError extends Error {
	constructor(
		readonly code: 'invalid_redirect_uri' | 'invalid_client_metadata',
		message: string,
	) {
		super(message);
	}
}

interface ClientRow {
	id: string;
	kind: 'dcr' | 'cimd';
	name: string | null;
	redirect_uris: string;
	fetched_at: number | null;
}

const fromRow = (row: ClientRow): Client => ({ id: row.id, kind: row.kind, name: row.name, redirectUris: JSON.parse(row.redirect_uris) as string[] });

export function clientStore(db: D1Database, now: () => number, fetchMetadata: MetadataFetch) {
	async function fetchDocument(url: string): Promise<{ name: string | null; redirectUris: string[] }> {
		if (!isPublicHost(new URL(url).hostname)) throw new Error('metadata host is not public');
		const res = await fetchMetadata(url, {
			headers: { Accept: 'application/json' },
			redirect: 'manual',
			signal: AbortSignal.timeout(CIMD_TIMEOUT_MS),
		});
		if (res.status !== 200) throw new Error(`metadata fetch returned ${res.status}`);
		const text = await res.text();
		if (text.length > CIMD_MAX_BYTES) throw new Error('metadata document too large');
		const doc = JSON.parse(text) as Record<string, unknown>;
		if (doc.client_id !== url) throw new Error('client_id does not match its URL');
		const uris = doc.redirect_uris;
		if (!Array.isArray(uris) || uris.length === 0 || uris.length > MAX_REDIRECT_URIS) throw new Error('redirect_uris missing');
		for (const uri of uris) {
			const problem = redirectUriProblem(uri);
			if (problem) throw new Error(problem);
		}
		// The list says what the client can do; the single method is only its preference (MCP SEP-3149).
		// ChatGPT prefers private_key_jwt but takes "none", the one method this issuer advertises.
		const methods = Array.isArray(doc.token_endpoint_auth_methods_supported)
			? doc.token_endpoint_auth_methods_supported
			: [doc.token_endpoint_auth_method ?? 'none'];
		if (!methods.includes('none')) throw new Error('only public clients are supported');
		return { name: typeof doc.client_name === 'string' ? doc.client_name.slice(0, 255) : null, redirectUris: uris as string[] };
	}

	return {
		/** The client for `clientId`, or null when unknown (or its metadata document is unusable). */
		async resolve(clientId: string): Promise<Client | null> {
			const row = await db.prepare('SELECT id, kind, name, redirect_uris, fetched_at FROM clients WHERE id = ?').bind(clientId).first<ClientRow>();
			if (!isMetadataUrl(clientId)) return row && row.kind === 'dcr' ? fromRow(row) : null;
			const t = now();
			if (row && row.fetched_at !== null && t - row.fetched_at < CIMD_CACHE_S) return fromRow(row);
			try {
				const doc = await fetchDocument(clientId);
				await db
					.prepare(
						`INSERT INTO clients (id, kind, name, redirect_uris, created_at, fetched_at) VALUES (?, 'cimd', ?, ?, ?, ?)
						 ON CONFLICT(id) DO UPDATE SET name = excluded.name, redirect_uris = excluded.redirect_uris, fetched_at = excluded.fetched_at`,
					)
					.bind(clientId, doc.name, JSON.stringify(doc.redirectUris), t, t)
					.run();
				return { id: clientId, kind: 'cimd', name: doc.name, redirectUris: doc.redirectUris };
			} catch (err) {
				console.warn(`[issuer] client metadata document ${clientId} unusable: ${(err as Error).message}`);
				// A temporarily unreachable document doesn't lock out a client we already know
				return row ? fromRow(row) : null;
			}
		},

		/** RFC 7591 registration of a public client. Throws RegistrationError. */
		async register(body: Record<string, unknown>): Promise<Client & { issuedAt: number }> {
			const uris = body.redirect_uris;
			if (!Array.isArray(uris) || uris.length === 0) throw new RegistrationError('invalid_redirect_uri', 'redirect_uris is required');
			if (uris.length > MAX_REDIRECT_URIS) throw new RegistrationError('invalid_redirect_uri', `at most ${MAX_REDIRECT_URIS} redirect_uris`);
			for (const uri of uris) {
				const problem = redirectUriProblem(uri);
				if (problem) throw new RegistrationError('invalid_redirect_uri', problem);
			}
			const method = body.token_endpoint_auth_method;
			if (method !== undefined && method !== 'none') {
				throw new RegistrationError('invalid_client_metadata', 'only public clients (token_endpoint_auth_method "none") are supported');
			}
			const grants = body.grant_types ?? ['authorization_code', 'refresh_token'];
			if (!Array.isArray(grants) || grants.some((g) => g !== 'authorization_code' && g !== 'refresh_token')) {
				throw new RegistrationError('invalid_client_metadata', 'grant_types may only contain authorization_code and refresh_token');
			}
			const responses = body.response_types ?? ['code'];
			if (!Array.isArray(responses) || responses.some((r) => r !== 'code')) {
				throw new RegistrationError('invalid_client_metadata', 'response_types may only contain code');
			}
			const name = typeof body.client_name === 'string' ? body.client_name.slice(0, 255) : null;
			const id = `dcr_${randomToken(16)}`;
			const t = now();
			await db.batch([
				// Registrations nobody used for 30 days go away
				db.prepare("DELETE FROM clients WHERE kind = 'dcr' AND COALESCE(last_used_at, created_at) < ?").bind(t - DCR_IDLE_S),
				db
					.prepare("INSERT INTO clients (id, kind, name, redirect_uris, created_at) VALUES (?, 'dcr', ?, ?, ?)")
					.bind(id, name, JSON.stringify(uris), t),
			]);
			return { id, kind: 'dcr', name, redirectUris: uris as string[], issuedAt: t };
		},

		async touch(clientId: string) {
			await db.prepare('UPDATE clients SET last_used_at = ? WHERE id = ?').bind(now(), clientId).run();
		},
	};
}
