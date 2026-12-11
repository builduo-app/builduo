/**
 * ctx.ai on Node (D34): any OpenAI-compatible API (OpenAI, Mistral, Groq, Together, OpenRouter,
 * Ollama, vLLM, LM Studio, …) or Anthropic's Claude. Same interface as the hosted Workers AI one.
 */
import type { AiClient, AiMessage, GenerateOptions } from '@builduo/framework';

export interface OpenAiCompatibleOptions {
	provider: 'openai';
	/** e.g. https://api.openai.com/v1, http://localhost:11434/v1 (Ollama) */
	baseUrl?: string;
	apiKey?: string;
	model?: string;
	embeddingModel?: string;
	fetch?: typeof fetch;
}

export interface AnthropicOptions {
	provider: 'anthropic';
	apiKey?: string;
	baseUrl?: string;
	model?: string;
	maxTokens?: number;
	/** Embeddings come from another provider: Anthropic has no embeddings API. */
	embeddings?: Omit<OpenAiCompatibleOptions, 'provider'>;
	/** The Anthropic client to use (tests); `@anthropic-ai/sdk` is loaded when omitted. */
	client?: AnthropicLike;
}

export type AiOptions = OpenAiCompatibleOptions | AnthropicOptions;

/** The part of the Anthropic SDK client this uses. */
export interface AnthropicLike {
	messages: {
		create(params: {
			model: string;
			max_tokens: number;
			system?: string;
			messages: { role: 'user' | 'assistant'; content: string }[];
		}): Promise<{ content: { type: string; text?: string }[]; stop_reason?: string | null }>;
	};
}

export const DEFAULT_OPENAI_MODEL = 'gpt-4o-mini';
export const DEFAULT_OPENAI_EMBEDDING_MODEL = 'text-embedding-3-small';
export const DEFAULT_ANTHROPIC_MODEL = 'claude-opus-5-5';

function conversation(options: GenerateOptions): { system?: string; messages: AiMessage[] } {
	const system = [options.system, ...(options.messages ?? []).filter((m) => m.role === 'system').map((m) => m.content)]
		.filter(Boolean)
		.join('\n\n');
	const messages = [
		...(options.messages ?? []).filter((m) => m.role !== 'system'),
		...(options.prompt ? [{ role: 'user' as const, content: options.prompt }] : []),
	];
	if (!messages.some((m) => m.role === 'user')) throw new Error('ctx.ai.generate needs a prompt or messages');
	return { system: system || undefined, messages };
}

function openAiEmbed(options: Omit<OpenAiCompatibleOptions, 'provider'>) {
	const doFetch = options.fetch ?? fetch;
	const baseUrl = (options.baseUrl ?? 'https://api.openai.com/v1').replace(/\/+$/, '');
	return async (texts: string[], opts: { model?: string } = {}): Promise<number[][]> => {
		if (texts.length === 0) return [];
		const res = await doFetch(`${baseUrl}/embeddings`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json', ...(options.apiKey ? { Authorization: `Bearer ${options.apiKey}` } : {}) },
			body: JSON.stringify({ model: opts.model ?? options.embeddingModel ?? DEFAULT_OPENAI_EMBEDDING_MODEL, input: texts }),
		});
		if (!res.ok) throw new Error(`ctx.ai.embed: the provider answered ${res.status}: ${(await res.text()).slice(0, 200)}`);
		const body = (await res.json()) as { data?: { index?: number; embedding: number[] }[] };
		return [...(body.data ?? [])].sort((a, b) => (a.index ?? 0) - (b.index ?? 0)).map((d) => d.embedding);
	};
}

export function createOpenAiCompatibleClient(options: Omit<OpenAiCompatibleOptions, 'provider'>): AiClient {
	const doFetch = options.fetch ?? fetch;
	const baseUrl = (options.baseUrl ?? 'https://api.openai.com/v1').replace(/\/+$/, '');
	return {
		async generate(opts) {
			const { system, messages } = conversation(opts);
			const res = await doFetch(`${baseUrl}/chat/completions`, {
				method: 'POST',
				headers: { 'Content-Type': 'application/json', ...(options.apiKey ? { Authorization: `Bearer ${options.apiKey}` } : {}) },
				body: JSON.stringify({
					model: opts.model ?? options.model ?? DEFAULT_OPENAI_MODEL,
					messages: [...(system ? [{ role: 'system', content: system }] : []), ...messages],
					...(opts.maxTokens ? { max_tokens: opts.maxTokens } : {}),
				}),
			});
			if (!res.ok) throw new Error(`ctx.ai.generate: the provider answered ${res.status}: ${(await res.text()).slice(0, 200)}`);
			const body = (await res.json()) as { choices?: { message?: { content?: string | null } }[] };
			return { text: body.choices?.[0]?.message?.content ?? '' };
		},
		embed: openAiEmbed(options),
	};
}

async function loadAnthropic(options: AnthropicOptions): Promise<AnthropicLike> {
	let mod: { default: new (opts: { apiKey?: string; baseURL?: string }) => AnthropicLike };
	try {
		mod = (await import('@anthropic-ai/sdk')) as unknown as typeof mod;
	} catch {
		throw new Error('ctx.ai with AI_PROVIDER=anthropic needs the Anthropic SDK: npm install @anthropic-ai/sdk');
	}
	// With no apiKey, the SDK reads ANTHROPIC_API_KEY (or another configured credential) itself
	return new mod.default({ ...(options.apiKey ? { apiKey: options.apiKey } : {}), ...(options.baseUrl ? { baseURL: options.baseUrl } : {}) });
}

export function createAnthropicClient(options: Omit<AnthropicOptions, 'provider'>): AiClient {
	let client: Promise<AnthropicLike> | null = options.client ? Promise.resolve(options.client) : null;
	const embed = options.embeddings ? openAiEmbed(options.embeddings) : null;
	return {
		async generate(opts) {
			const { system, messages } = conversation(opts);
			client ??= loadAnthropic({ provider: 'anthropic', ...options });
			const response = await (await client).messages.create({
				model: opts.model ?? options.model ?? DEFAULT_ANTHROPIC_MODEL,
				max_tokens: opts.maxTokens ?? options.maxTokens ?? 16000,
				...(system ? { system } : {}),
				messages: messages.map((m) => ({ role: m.role as 'user' | 'assistant', content: m.content })),
			});
			if (response.stop_reason === 'refusal') throw new Error('ctx.ai.generate: the model declined this request');
			return { text: response.content.map((b) => (b.type === 'text' ? (b.text ?? '') : '')).join('') };
		},
		async embed(texts, opts) {
			if (!embed) {
				throw new Error(
					'ctx.ai.embed: Anthropic has no embeddings API. Set AI_EMBEDDINGS_BASE_URL (and AI_EMBEDDINGS_API_KEY) to an OpenAI-compatible embeddings provider.',
				);
			}
			return embed(texts, opts);
		},
	};
}

export function createAiClient(options: AiOptions): AiClient {
	return options.provider === 'anthropic' ? createAnthropicClient(options) : createOpenAiCompatibleClient(options);
}

/** ctx.ai when no provider is configured: says how to set one. */
export const unconfiguredAi: AiClient = {
	async generate() {
		throw new Error('ctx.ai isn\'t configured: set AI_PROVIDER (openai or anthropic) and its API key');
	},
	async embed() {
		throw new Error('ctx.ai isn\'t configured: set AI_PROVIDER (openai or anthropic) and its API key');
	},
};
