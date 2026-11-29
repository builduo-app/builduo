/**
 * A mock OpenID Connect provider for tests: discovery document, JWKS and a token endpoint, served
 * through a fetch stub. Tokens are real RS256 (or ES256) JWTs signed with keys made per provider.
 */
export interface MockProvider {
	issuer: string;
	jwksUrl: string;
	tokenEndpoint: string;
	/** Sign an access token; claims override the defaults. */
	token(claims?: Record<string, unknown>, opts?: { kid?: string; alg?: 'RS256' | 'ES256'; foreignKey?: boolean }): Promise<string>;
	/** Answer a provider URL, or null when the URL isn't the provider's. */
	handle(request: Request): Promise<Response | null>;
	/** Make the JWKS and discovery endpoints fail (outage). */
	down: boolean;
	jwksFetches: number;
}

function b64url(bytes: Uint8Array | string) {
	const raw = typeof bytes === 'string' ? new TextEncoder().encode(bytes) : bytes;
	let bin = '';
	for (const b of raw) bin += String.fromCharCode(b);
	return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export async function mockProvider(
	issuer = 'https://idp.example.test',
	defaults: Record<string, unknown> = {},
	/** A second key set of the same issuer (Builduo's API-token keys): its own JWKS path and RSA kid. */
	keys: { jwksPath?: string; rsaKid?: string } = {},
): Promise<MockProvider> {
	const rsa = (await crypto.subtle.generateKey(
		{ name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
		true,
		['sign', 'verify'],
	)) as CryptoKeyPair;
	const ec = (await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify'])) as CryptoKeyPair;
	// Never published: a token signed with it must not verify, whatever kid it names
	const foreign = (await crypto.subtle.generateKey(
		{ name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
		true,
		['sign', 'verify'],
	)) as CryptoKeyPair;
	const rsaKid = keys.rsaKid ?? 'rsa1';
	const rsaJwk = { ...(await crypto.subtle.exportKey('jwk', rsa.publicKey)), kid: rsaKid, use: 'sig', alg: 'RS256' };
	const ecJwk = { ...(await crypto.subtle.exportKey('jwk', ec.publicKey)), kid: 'ec1', use: 'sig', alg: 'ES256' };
	const jwksUrl = `${issuer}${keys.jwksPath ?? '/jwks'}`;
	const tokenEndpoint = `${issuer}/oauth/token`;

	const provider: MockProvider = {
		issuer,
		jwksUrl,
		tokenEndpoint,
		down: false,
		jwksFetches: 0,
		async token(claims = {}, opts = {}) {
			const alg = opts.alg ?? 'RS256';
			const now = Math.floor(Date.now() / 1000);
			const body = { iss: issuer, sub: 'user-123', exp: now + 3600, iat: now, email: 'ada@example.test', name: 'Ada', ...defaults, ...claims };
			const input = `${b64url(JSON.stringify({ alg, typ: 'JWT', kid: opts.kid ?? (alg === 'RS256' ? rsaKid : 'ec1') }))}.${b64url(JSON.stringify(body))}`;
			const data = new TextEncoder().encode(input);
			const sig =
				alg === 'RS256'
					? await crypto.subtle.sign('RSASSA-PKCS1-v1_5', opts.foreignKey ? foreign.privateKey : rsa.privateKey, data)
					: await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, ec.privateKey, data);
			return `${input}.${b64url(new Uint8Array(sig))}`;
		},
		async handle(request) {
			const url = request.url;
			if (url === `${issuer}/.well-known/openid-configuration`) {
				if (provider.down) return new Response('down', { status: 503 });
				return Response.json({ issuer, jwks_uri: jwksUrl, token_endpoint: tokenEndpoint, authorization_endpoint: `${issuer}/authorize` });
			}
			if (url === jwksUrl) {
				provider.jwksFetches++;
				if (provider.down) return new Response('down', { status: 503 });
				return Response.json({ keys: [rsaJwk, ecJwk] });
			}
			if (url === tokenEndpoint && request.method === 'POST') {
				// Stands in for the authorization-code exchange: the resource asked for becomes `aud`
				const form = new URLSearchParams(await request.text());
				const aud = form.get('resource') ?? form.get('audience') ?? '';
				return Response.json({ access_token: await provider.token({ aud, scope: form.get('scope') ?? '' }), token_type: 'Bearer', expires_in: 3600 });
			}
			return null;
		},
	};
	return provider;
}
