/**
 * Signing keys: a private ES256 JWK (`ISSUER_SIGNING_KEY`) signs; it and the optional previous
 * key (`ISSUER_SIGNING_KEY_PREVIOUS`) are published in the JWKS. A key's `kid` is its RFC 7638
 * thumbprint, so the same key always has the same id and nothing extra needs storing.
 */
import { b64url } from './util.js';

export interface PublicJwk {
	kty: 'EC';
	crv: 'P-256';
	x: string;
	y: string;
	kid: string;
	use: 'sig';
	alg: 'ES256';
}

export interface Jwks {
	keys: PublicJwk[];
}

export interface SigningKeys {
	kid: string;
	privateKey: CryptoKey;
	jwks: Jwks;
}

export class SigningKeyError extends Error {}

const cache = new Map<string, Promise<SigningKeys>>();

async function thumbprint(jwk: { crv: string; kty: string; x: string; y: string }): Promise<string> {
	// RFC 7638: required members only, in lexicographic order, no whitespace
	const canonical = JSON.stringify({ crv: jwk.crv, kty: jwk.kty, x: jwk.x, y: jwk.y });
	return b64url(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(canonical)));
}

function parseJwk(raw: string, name: string): JsonWebKey {
	let jwk: JsonWebKey;
	try {
		jwk = JSON.parse(raw) as JsonWebKey;
	} catch {
		throw new SigningKeyError(`${name} is not JSON: it must be a private ES256 JWK`);
	}
	if (jwk.kty !== 'EC' || jwk.crv !== 'P-256' || !jwk.x || !jwk.y) {
		throw new SigningKeyError(`${name} must be an EC P-256 (ES256) JWK`);
	}
	return jwk;
}

async function publicOf(jwk: JsonWebKey): Promise<PublicJwk> {
	const base = { kty: 'EC' as const, crv: 'P-256' as const, x: jwk.x!, y: jwk.y! };
	return { ...base, kid: await thumbprint(base), use: 'sig', alg: 'ES256' };
}

async function load(current: string, previous?: string): Promise<SigningKeys> {
	const jwk = parseJwk(current, 'ISSUER_SIGNING_KEY');
	if (!jwk.d) throw new SigningKeyError('ISSUER_SIGNING_KEY must be a private key (it has no "d")');
	let privateKey: CryptoKey;
	try {
		privateKey = await crypto.subtle.importKey(
			'jwk',
			{ kty: 'EC', crv: 'P-256', x: jwk.x, y: jwk.y, d: jwk.d },
			{ name: 'ECDSA', namedCurve: 'P-256' },
			false,
			['sign'],
		);
	} catch {
		throw new SigningKeyError('ISSUER_SIGNING_KEY could not be imported as an ES256 key');
	}
	const pub = await publicOf(jwk);
	const keys = [pub];
	if (previous?.trim()) {
		const prev = await publicOf(parseJwk(previous, 'ISSUER_SIGNING_KEY_PREVIOUS'));
		if (prev.kid !== pub.kid) keys.push(prev);
	}
	return { kid: pub.kid, privateKey, jwks: { keys } };
}

/** The signing keys for these secrets (cached per isolate). Throws SigningKeyError. */
export function signingKeys(current: string, previous?: string): Promise<SigningKeys> {
	const key = `${current}\n${previous ?? ''}`;
	let hit = cache.get(key);
	if (!hit) {
		hit = load(current, previous);
		hit.catch(() => cache.delete(key));
		cache.set(key, hit);
	}
	return hit;
}

/** A new private ES256 JWK, as `buildee issuer keygen` and `buildee self-host` produce. */
export async function generateSigningKey(): Promise<JsonWebKey> {
	const pair = (await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify'])) as CryptoKeyPair;
	const jwk = (await crypto.subtle.exportKey('jwk', pair.privateKey)) as JsonWebKey;
	return { kty: jwk.kty, crv: jwk.crv, x: jwk.x, y: jwk.y, d: jwk.d };
}

/** A compact JWS (ES256) over `claims`. */
export async function signJwt(keys: SigningKeys, claims: Record<string, unknown>, typ = 'JWT'): Promise<string> {
	const input = `${b64url(JSON.stringify({ alg: 'ES256', typ, kid: keys.kid }))}.${b64url(JSON.stringify(claims))}`;
	const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, keys.privateKey, new TextEncoder().encode(input));
	return `${input}.${b64url(sig)}`;
}
