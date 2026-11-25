/**
 * Per-tool scopes (D7): a tool can declare scopes (`tool({ scopes: ["invoices:write"] })`); a
 * caller may call it only when they hold every one of them. The gateway enforces this before the
 * app sees the call and hides tools the caller can't call from `tools/list`. Tools that declare no
 * scopes are open to everyone the gateway admits.
 */

/** Required scopes per tool name. A tool that isn't listed needs none. */
export type ToolScopeMap = Record<string, string[]>;

/**
 * The scopes `tool` needs. Own keys only: a tool called `constructor` or `__proto__` must not
 * resolve to something on Object.prototype.
 */
export function requiredScopes(map: ToolScopeMap | null | undefined, tool: string): string[] {
	if (!map || !Object.prototype.hasOwnProperty.call(map, tool)) return [];
	const required = map[tool];
	return Array.isArray(required) ? required : [];
}

/** The scopes `tool` needs that `held` lacks (empty when the caller may call it). */
export function missingScopes(map: ToolScopeMap | null | undefined, tool: string, held: readonly string[]): string[] {
	return requiredScopes(map, tool).filter((s) => !held.includes(s));
}

/** Whether the map names any scope at all (no map, or only scope-less tools, means nothing to enforce). */
export function hasToolScopes(map: ToolScopeMap | null | undefined): map is ToolScopeMap {
	return !!map && Object.values(map).some((s) => Array.isArray(s) && s.length > 0);
}

/** Every scope some tool declares, sorted and without duplicates (advertised in the metadata). */
export function declaredScopes(map: ToolScopeMap | null | undefined): string[] {
	if (!map) return [];
	return [...new Set(Object.values(map).flat())].sort();
}

/**
 * The scopes the caller holds now: the token's, minus any the deployment says were taken away
 * since it was issued (`current`, null for no narrowing). The base scope the gateway already
 * checked always stays.
 */
export function heldScopes(tokenScopes: readonly string[], current: readonly string[] | null | undefined, base?: string): string[] {
	if (!current) return [...tokenScopes];
	return tokenScopes.filter((s) => s === base || current.includes(s));
}

/** The JSON-RPC messages in a request body (single or batch). */
export function rpcMessages(body: unknown): { method?: unknown; id?: unknown; params?: any }[] {
	const messages = Array.isArray(body) ? body : [body];
	return messages.filter((m): m is { method?: unknown; id?: unknown; params?: any } => !!m && typeof m === 'object');
}

function filterReply(reply: any, listIds: unknown[], map: ToolScopeMap, held: readonly string[]): any {
	if (!reply || typeof reply !== 'object' || !listIds.includes(reply.id)) return reply;
	const tools = reply.result?.tools;
	if (!Array.isArray(tools)) return reply;
	return {
		...reply,
		result: {
			...reply.result,
			tools: tools.filter((t: any) => typeof t?.name === 'string' && missingScopes(map, t.name, held).length === 0),
		},
	};
}

/**
 * Filter one JSON-RPC payload (single reply or batch). Null when it isn't JSON: the caller then
 * refuses the answer rather than pass it on unfiltered.
 */
function filterJson(text: string, listIds: unknown[], map: ToolScopeMap, held: readonly string[]): string | null {
	let value: unknown;
	try {
		value = JSON.parse(text);
	} catch {
		return null;
	}
	const out = Array.isArray(value) ? value.map((r) => filterReply(r, listIds, map, held)) : filterReply(value, listIds, map, held);
	return JSON.stringify(out);
}

/**
 * Filter an SSE body event by event: an event's `data:` lines are joined (the SSE rule), parsed,
 * filtered and written back as one line. CRLF and CR line ends are accepted. Null when an event
 * carries data that isn't JSON.
 */
function filterSse(text: string, listIds: unknown[], map: ToolScopeMap, held: readonly string[]): string | null {
	const events = text.replace(/\r\n?/g, '\n').split(/\n\n/);
	const out: string[] = [];
	for (const event of events) {
		const lines = event.split('\n');
		const data = lines.filter((l) => l.startsWith('data:')).map((l) => l.slice(5).replace(/^ /, ''));
		if (!data.length) {
			out.push(event);
			continue;
		}
		const filtered = filterJson(data.join('\n'), listIds, map, held);
		if (filtered === null) return null;
		out.push([...lines.filter((l) => !l.startsWith('data:')), `data: ${filtered}`].join('\n'));
	}
	return out.join('\n\n');
}

/**
 * The app's answer with the tools the caller can't call removed from the `tools/list` replies
 * (`listIds`: the ids of the tools/list requests). Handles JSON and SSE (streamable HTTP) bodies.
 * A body it can't read is replaced by a 502 JSON-RPC error rather than passed on unfiltered.
 */
export async function filterToolsList(response: Response, listIds: unknown[], map: ToolScopeMap, held: readonly string[]): Promise<Response> {
	const contentType = response.headers.get('content-type') ?? '';
	const text = await response.text();
	let body: string | null;
	if (contentType.includes('text/event-stream')) body = filterSse(text, listIds, map, held);
	else if (!text) body = text;
	else body = filterJson(text, listIds, map, held);

	const headers = new Headers(response.headers);
	headers.delete('content-length');
	if (body === null) {
		headers.set('content-type', 'application/json');
		const id = listIds.length === 1 ? listIds[0] : null;
		body = JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32603, message: 'The app returned a tool list the gateway could not read' } });
		return new Response(body, { status: 502, headers });
	}
	return new Response(body, { status: response.status, statusText: response.statusText, headers });
}
