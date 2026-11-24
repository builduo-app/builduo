/**
 * Tool-call parsing for logging hooks (D17, contract §5.6): which tools/call messages a request
 * carried, and how each one ended. Where records go is up to the deployment.
 */

export interface ToolCall {
	id: unknown;
	tool: string;
	input: unknown;
}

/** The tools/call requests in a JSON-RPC body (single or batch). */
export function toolCallsIn(body: unknown): ToolCall[] {
	const messages = Array.isArray(body) ? body : [body];
	const calls: ToolCall[] = [];
	for (const m of messages) {
		if (!m || typeof m !== 'object') continue;
		const msg = m as { method?: unknown; id?: unknown; params?: { name?: unknown; arguments?: unknown } };
		if (msg.method !== 'tools/call') continue;
		calls.push({ id: msg.id, tool: typeof msg.params?.name === 'string' ? msg.params.name : 'unknown', input: msg.params?.arguments ?? null });
	}
	return calls;
}

export interface RpcResponse {
	id?: unknown;
	result?: any;
	error?: unknown;
}

/** JSON-RPC responses from a JSON or SSE (streamable HTTP) response body. */
export function rpcResponsesIn(contentType: string, text: string): RpcResponse[] {
	const parse = (s: string) => {
		try {
			const v = JSON.parse(s);
			return Array.isArray(v) ? v : [v];
		} catch {
			return [];
		}
	};
	if (contentType.includes('text/event-stream')) {
		return text
			.split('\n')
			.filter((l) => l.startsWith('data:'))
			.flatMap((l) => parse(l.slice(5).trim()));
	}
	return parse(text);
}

export interface ToolCallOutcome {
	call: ToolCall;
	status: 'ok' | 'error';
	reply: RpcResponse | undefined;
}

/** Each call with its reply from the app's response, and whether it failed. */
export async function toolCallOutcomes(calls: ToolCall[], response: Response): Promise<ToolCallOutcome[]> {
	let responses: RpcResponse[] = [];
	try {
		responses = rpcResponsesIn(response.headers.get('content-type') ?? '', await response.text());
	} catch {
		// Unreadable body: judged by HTTP status only
	}
	return calls.map((call) => {
		const reply = responses.find((r) => r.id === call.id);
		const failed = !response.ok || !reply || reply.error !== undefined || reply.result?.isError === true;
		return { call, status: failed ? 'error' : 'ok', reply };
	});
}
