/**
 * Signed identity headers (D8, contract §5.4), built with the shared contract module.
 */
import { GATEWAY_HEADER_PREFIX, signGatewayHeaders, type GatewayIdentity } from './contract.js';

/** Remove what a client could forge, then add the signed identity (newest secret). */
export async function applyIdentity(
	headers: Headers,
	identity: GatewayIdentity | null,
	sign: { secret: string; method: string; path: string; now?: number } | null,
): Promise<void> {
	stripClientHeaders(headers);
	if (!identity || !sign) return;
	const signed = await signGatewayHeaders(identity, sign);
	for (const [name, value] of Object.entries(signed)) headers.set(name, value);
}

/** Any client-sent X-Builduo-* is removed everywhere; Authorization and Cookie on the MCP path. */
export function stripClientHeaders(headers: Headers, keepAuth = false): void {
	const doomed: string[] = [];
	headers.forEach((_, name) => {
		if (name.toLowerCase().startsWith(GATEWAY_HEADER_PREFIX)) doomed.push(name);
	});
	for (const name of doomed) headers.delete(name);
	if (!keepAuth) {
		headers.delete('authorization');
		headers.delete('cookie');
	}
}
