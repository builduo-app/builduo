/** Encoding, randomness and hashing shared by the issuer. WebCrypto only: no dependencies. */
const encoder = new TextEncoder();

export function b64url(input: ArrayBuffer | Uint8Array | string): string {
	const bytes = typeof input === 'string' ? encoder.encode(input) : input instanceof Uint8Array ? input : new Uint8Array(input);
	let bin = '';
	for (const b of bytes) bin += String.fromCharCode(b);
	return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function b64urlDecode(value: string): Uint8Array<ArrayBuffer> {
	const b64 = value.replace(/-/g, '+').replace(/_/g, '/');
	const bin = atob(b64 + '='.repeat((4 - (b64.length % 4)) % 4));
	const out = new Uint8Array(bin.length);
	for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
	return out;
}

/** A URL-safe random string with `bytes` of entropy (256 bits by default). */
export function randomToken(bytes = 32): string {
	return b64url(crypto.getRandomValues(new Uint8Array(bytes)));
}

/** SHA-256 of a string, base64url: how credentials are stored. */
export async function sha256(value: string): Promise<string> {
	return b64url(await crypto.subtle.digest('SHA-256', encoder.encode(value)));
}

const BASE32 = 'abcdefghijklmnopqrstuvwxyz234567';

/** `usr_` + 26 base32 characters (130 random bits): the person's id at every app this issuer serves. */
export function newUserId(): string {
	const bytes = crypto.getRandomValues(new Uint8Array(26));
	let id = 'usr_';
	for (const b of bytes) id += BASE32[b & 31];
	return id;
}

export const USER_ID_PATTERN = /^usr_[a-z2-7]{26}$/;

/** Constant-time comparison of two strings. */
export function safeEqual(a: string, b: string): boolean {
	if (a.length !== b.length) return false;
	let diff = 0;
	for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
	return diff === 0;
}

export function isLoopbackHost(hostname: string): boolean {
	const h = hostname.toLowerCase();
	return h === 'localhost' || h === '127.0.0.1' || h === '[::1]';
}

export const trimSlash = (url: string) => url.replace(/\/+$/, '');

export const list = (value: string | undefined) =>
	(value ?? '')
		.split(',')
		.map((v) => v.trim())
		.filter(Boolean);
