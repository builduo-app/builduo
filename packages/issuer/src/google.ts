/**
 * Signing in with Google: the OpenID Connect code flow with PKCE, for the issuer's own sign-in
 * page. It answers one question, which email address this person controls; who may sign in is
 * still up to the allowlist.
 */
import { b64urlDecode, sha256 } from './util.js';

export interface GoogleOptions {
	/** An OAuth client of type "Web application", with `<issuer URL>/sign-in/google/callback` as a redirect URI. */
	clientId: string;
	clientSecret: string;
}

/** Reaches Google's token endpoint (tests replace it). */
export type GoogleFetch = (url: string, init: RequestInit) => Promise<Response>;

const AUTHORIZE_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const ISSUERS = ['https://accounts.google.com', 'accounts.google.com'];
const TIMEOUT_MS = 10_000;
const CLOCK_SKEW_S = 60;

export async function googleAuthorizeUrl(google: GoogleOptions, o: { redirectUri: string; state: string; nonce: string; verifier: string }): Promise<string> {
	const url = new URL(AUTHORIZE_URL);
	url.search = String(
		new URLSearchParams({
			client_id: google.clientId,
			redirect_uri: o.redirectUri,
			response_type: 'code',
			scope: 'openid email',
			state: o.state,
			nonce: o.nonce,
			// The S256 challenge is the same base64url SHA-256 used for stored credentials
			code_challenge: await sha256(o.verifier),
			code_challenge_method: 'S256',
			// Always let the person choose: browsers are often signed in to several accounts
			prompt: 'select_account',
		}),
	);
	return url.toString();
}

export type GoogleIdentity = { email: string } | { problem: 'failed' | 'unverified'; detail: string };

/**
 * Exchange Google's code for the person's email address.
 *
 * The ID token comes straight from Google over TLS in answer to our client secret, so its claims
 * are checked but not its signature (OpenID Connect Core §3.1.3.7, rule 6).
 */
export async function googleIdentity(
	google: GoogleOptions,
	o: { code: string; redirectUri: string; verifier: string; nonce: string; now: number },
	fetcher: GoogleFetch = (url, init) => fetch(url, init),
): Promise<GoogleIdentity> {
	const failed = (detail: string) => ({ problem: 'failed' as const, detail });
	let claims: Record<string, unknown>;
	try {
		const res = await fetcher(TOKEN_URL, {
			method: 'POST',
			headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
			body: new URLSearchParams({
				grant_type: 'authorization_code',
				code: o.code,
				client_id: google.clientId,
				client_secret: google.clientSecret,
				redirect_uri: o.redirectUri,
				code_verifier: o.verifier,
			}).toString(),
			redirect: 'manual',
			signal: AbortSignal.timeout(TIMEOUT_MS),
		});
		const body = (await res.json()) as { id_token?: unknown; error?: unknown };
		// `error` is a code like invalid_client: enough to fix the setup, and never a credential
		if (!res.ok || typeof body.id_token !== 'string') return failed(`Google's token endpoint answered ${res.status} ${typeof body.error === 'string' ? body.error : ''}`.trim());
		claims = JSON.parse(new TextDecoder().decode(b64urlDecode(body.id_token.split('.')[1] ?? ''))) as Record<string, unknown>;
	} catch (err) {
		return failed(`Google's token endpoint could not be used: ${(err as Error).message}`);
	}
	if (!ISSUERS.includes(claims.iss as string)) return failed('the ID token has another issuer');
	if (claims.aud !== google.clientId) return failed('the ID token is for another client');
	if (typeof claims.exp !== 'number' || claims.exp + CLOCK_SKEW_S <= o.now) return failed('the ID token has expired');
	if (claims.nonce !== o.nonce) return failed('the ID token answers another sign-in');
	if (typeof claims.email !== 'string' || !claims.email.includes('@')) return failed('the ID token has no email address');

	// Google only vouches for addresses it hosts: Gmail, and Workspace domains (`hd`). A Google
	// account made with any other address keeps it even after the mailbox changes hands, and here
	// the address decides whose account this is.
	const email = claims.email.trim().toLowerCase();
	const hosted = /@(gmail|googlemail)\.com$/.test(email) || (typeof claims.hd === 'string' && claims.hd !== '');
	if (claims.email_verified !== true || !hosted) return { problem: 'unverified', detail: 'Google does not host this address' };
	return { email };
}
