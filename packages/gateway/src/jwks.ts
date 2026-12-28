/**
 * OAuth access-token verification against an OpenID provider's JWKS (contract §5.2): RS256 or
 * ES256, keys cached per JWKS URL. Fails closed: when the keys can't be loaded the gateway answers
 * 503 and never forwards.
 */
interface Jwk extends JsonWebKey {
	kid?: string;
}

export interface AccessClaims {
	iss: string;
	aud: string | string[];
	sub: string;
	exp: number;
	nbf?: number;
	iat?: number;
	/** Space-separated scopes (OAuth `scope`) */
	scope?: string;
	/** Scopes as an array (some providers, e.g. Okta and Microsoft, use `scp`) */
	scp?: string[] | string;
	token_use?: string;
	email?: string;
	name?: string;
	tenant?: string;
	client_id?: string;
	azp?: string;
	[claim: string]: unknown;
}

export class JwksUnavailableError extends Error {}
export class TokenError extends Error {}

/** Keys are refreshed after this long. */
export const KEYS_TTL_MS = 10 * 60_000;
/** After a failed refresh, cached keys may be used up to this age; then requests fail closed. */
export const KEYS_STALE_GRACE_MS = 2 * KEYS_TTL_MS;
/** Minimum time between fetch attempts (failed refreshes, unknown kids). */
export const REFETCH_MIN_MS = 30_000;
const LEEWAY_S = 30;

interface KeySet {
	at: number;
	byKid: Map<string, { key: CryptoKey; alg: string }>;
}

const keySets = new Map<string, KeySet>();
/** When the last fetch per URL was attempted, successful or not: see fetchKeys. */
const lastAttemptAt = new Map<string, number>();

export function clearJwksCache() {
	keySets.clear();
	lastAttemptAt.clear();
	directSets.clear();
}

async function importKey(jwk: Jwk): Promise<{ key: CryptoKey; alg: string } | null> {
	if (jwk.kty === 'RSA' && (!jwk.alg || jwk.alg === 'RS256')) {
		const key = await crypto.subtle.importKey('jwk', { ...jwk, alg: 'RS256' }, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']);
		return { key, alg: 'RS256' };
	}
	if (jwk.kty === 'EC' && jwk.crv === 'P-256' && (!jwk.alg || jwk.alg === 'ES256')) {
		const key = await crypto.subtle.importKey('jwk', { ...jwk, alg: 'ES256' }, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
		return { key, alg: 'ES256' };
	}
	return null;
}

/**
 * Holds back the next attempt from the start when there are keys the others can use meanwhile.
 * With none, as in a worker that just started, only a finished fetch holds it back: requests that
 * arrive during the first one fetch for themselves instead of failing. They don't share its
 * promise, because Workers can end the request that is waiting for it.
 */
async function fetchKeys(url: string, now: number) {
	const cached = keySets.get(url);
	if (cached && now - cached.at <= KEYS_STALE_GRACE_MS) lastAttemptAt.set(url, now);
	try {
		await loadKeys(url, now);
	} finally {
		lastAttemptAt.set(url, now);
	}
}

async function loadKeys(url: string, now: number) {
	let body: { keys?: Jwk[] };
	try {
		const res = await fetch(url, { headers: { Accept: 'application/json' } });
		if (!res.ok) throw new Error(`JWKS returned ${res.status}`);
		body = (await res.json()) as { keys?: Jwk[] };
	} catch (err) {
		throw new JwksUnavailableError((err as Error).message);
	}
	const byKid = new Map<string, { key: CryptoKey; alg: string }>();
	for (const jwk of body.keys ?? []) {
		if (!jwk.kid || (jwk.use && jwk.use !== 'sig')) continue;
		try {
			const imported = await importKey(jwk);
			if (imported) byKid.set(jwk.kid, imported);
		} catch {
			// A key we can't import is skipped, like one of an unsupported type
		}
	}
	if (byKid.size === 0) throw new JwksUnavailableError('JWKS has no usable keys');
	keySets.set(url, { at: now, byKid });
}

/**
 * The verification key for `kid`. Fresh keys are used as they are; expired keys are refreshed
 * (at most every REFETCH_MIN_MS). If the refresh fails, keys younger than KEYS_STALE_GRACE_MS
 * keep working; older ones fail closed (JwksUnavailableError → 503).
 */
async function keyFor(url: string, kid: string, now: number) {
	const cached = keySets.get(url);
	const fresh = cached && now - cached.at <= KEYS_TTL_MS;
	if (!fresh) {
		const last = lastAttemptAt.get(url) ?? 0;
		const mayAttempt = last === 0 || now - last >= REFETCH_MIN_MS;
		let failure: unknown = null;
		if (mayAttempt) {
			try {
				await fetchKeys(url, now);
			} catch (err) {
				failure = err;
			}
		}
		const usable = keySets.get(url);
		if (!usable || now - usable.at > KEYS_STALE_GRACE_MS) {
			throw failure instanceof JwksUnavailableError ? failure : new JwksUnavailableError('signing keys are stale and could not be refreshed');
		}
	}
	let key = keySets.get(url)!.byKid.get(kid) ?? null;
	// An unknown kid may be a fresh rotation: refetch, but not more than every 30 s
	if (!key && now - (lastAttemptAt.get(url) ?? 0) >= REFETCH_MIN_MS) {
		try {
			await fetchKeys(url, now);
		} catch {
			return null;
		}
		key = keySets.get(url)!.byKid.get(kid) ?? null;
	}
	return key;
}

/** A JSON Web Key Set, as an OpenID provider publishes it. */
export interface JwkSet {
	keys: JsonWebKey[];
}

/** A key set handed over directly (the `jwks` option), imported once per distinct set. */
const directSets = new Map<string, Map<string, { key: CryptoKey; alg: string }>>();

async function keyFromSet(source: () => JwkSet | Promise<JwkSet>, kid: string) {
	let set: JwkSet;
	try {
		set = await source();
	} catch (err) {
		throw new JwksUnavailableError(`the jwks option failed: ${(err as Error).message}`);
	}
	const id = JSON.stringify(set?.keys ?? []);
	let byKid = directSets.get(id);
	if (!byKid) {
		byKid = new Map();
		for (const jwk of (set?.keys ?? []) as Jwk[]) {
			if (!jwk.kid || (jwk.use && jwk.use !== 'sig')) continue;
			try {
				const imported = await importKey(jwk);
				if (imported) byKid.set(jwk.kid, imported);
			} catch {
				// skipped, as for a fetched set
			}
		}
		if (byKid.size === 0) throw new JwksUnavailableError('the jwks option has no usable keys');
		if (directSets.size > 16) directSets.clear();
		directSets.set(id, byKid);
	}
	return byKid.get(kid) ?? null;
}

function b64urlToBytes(value: string): Uint8Array<ArrayBuffer> {
	const b64 = value.replace(/-/g, '+').replace(/_/g, '/');
	const bin = atob(b64 + '='.repeat((4 - (b64.length % 4)) % 4));
	const out = new Uint8Array(bin.length);
	for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
	return out;
}

/** The token's scopes, from `scope` (space-separated) or `scp` (array or string). */
export function scopesOf(claims: AccessClaims): string[] {
	if (typeof claims.scope === 'string') return claims.scope.split(' ').filter(Boolean);
	if (Array.isArray(claims.scp)) return claims.scp.filter((s): s is string => typeof s === 'string');
	if (typeof claims.scp === 'string') return claims.scp.split(' ').filter(Boolean);
	return [];
}

export interface VerifyOptions {
	/** Where the provider publishes its keys. One of `jwksUrl` and `jwks` is required. */
	jwksUrl?: string;
	/** The keys themselves, for a provider in the same worker: nothing is fetched. */
	jwks?: () => JwkSet | Promise<JwkSet>;
	issuer: string;
	/** The token must be addressed to this audience (`aud`, string or array). */
	audience: string;
	/** A scope the token must carry; none required when unset. */
	scope?: string;
	/** A required `token_use` claim (Builduo's tokens say `oauth`); not checked when unset. */
	tokenUse?: string;
	/**
	 * Accept `aud` as an array that contains the audience (RFC 7519 allows it; OpenID providers
	 * send arrays when a token serves several APIs). Default true. Off, `aud` must be exactly the
	 * audience string: Builduo's dispatch worker keeps that, its issuer never sends arrays.
	 */
	audienceArray?: boolean;
	/** Accept a token without `exp` (Builduo API tokens that never expire; revoked by id instead). */
	allowNoExpiry?: boolean;
	now?: number;
}

/**
 * Verify signature, issuer, audience, expiry, and (when configured) scope and token_use. Throws
 * TokenError for a bad token and JwksUnavailableError when keys can't be loaded.
 */
export async function verifyAccessToken(token: string, opts: VerifyOptions): Promise<AccessClaims> {
	const nowMs = opts.now ?? Date.now();
	const parts = token.split('.');
	if (parts.length !== 3) throw new TokenError('malformed token');
	let header: { alg?: string; kid?: string };
	let claims: AccessClaims;
	try {
		header = JSON.parse(new TextDecoder().decode(b64urlToBytes(parts[0])));
		claims = JSON.parse(new TextDecoder().decode(b64urlToBytes(parts[1])));
	} catch {
		throw new TokenError('malformed token');
	}
	if ((header.alg !== 'RS256' && header.alg !== 'ES256') || !header.kid) throw new TokenError('unsupported token');

	if (!opts.jwks && !opts.jwksUrl) throw new JwksUnavailableError('no jwksUrl or jwks to verify against');
	const key = opts.jwks ? await keyFromSet(opts.jwks, header.kid) : await keyFor(opts.jwksUrl!, header.kid, nowMs);
	if (!key) throw new TokenError('unknown signing key');
	if (key.alg !== header.alg) throw new TokenError('algorithm does not match the key');
	const algorithm = header.alg === 'RS256' ? { name: 'RSASSA-PKCS1-v1_5' } : { name: 'ECDSA', hash: 'SHA-256' };
	const ok = await crypto.subtle.verify(algorithm, key.key, b64urlToBytes(parts[2]), new TextEncoder().encode(`${parts[0]}.${parts[1]}`));
	if (!ok) throw new TokenError('bad signature');

	const now = Math.floor(nowMs / 1000);
	if (opts.tokenUse !== undefined && claims.token_use !== opts.tokenUse) throw new TokenError('not an access token');
	if (claims.iss !== opts.issuer) throw new TokenError('wrong issuer');
	const audienceOk =
		claims.aud === opts.audience || (opts.audienceArray !== false && Array.isArray(claims.aud) && claims.aud.includes(opts.audience));
	if (!audienceOk) throw new TokenError('wrong audience');
	const noExpiry = claims.exp === undefined && opts.allowNoExpiry === true;
	if (!noExpiry && (typeof claims.exp !== 'number' || claims.exp + LEEWAY_S <= now)) throw new TokenError('expired');
	if (claims.nbf !== undefined && (typeof claims.nbf !== 'number' || claims.nbf - LEEWAY_S > now)) throw new TokenError('not valid yet');
	if (typeof claims.sub !== 'string' || !claims.sub) throw new TokenError('no subject');
	if (opts.scope && !scopesOf(claims).includes(opts.scope)) throw new TokenError('insufficient scope');
	return claims;
}
