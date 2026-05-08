/**
 * WorkersAIClient — LLMClient adapter for Cloudflare Workers AI.
 *
 * Bridges Stagehand's LLMClient interface to the Workers AI binding (`env.AI`).
 * Uses @cf/meta/llama-3.3-70b-instruct-fp8-fast by default.
 *
 * Source: https://github.com/cloudflare/playwright/blob/main/packages/playwright-cloudflare/examples/stagehand/src/worker/workersAIClient.ts
 */
import {
  CreateChatCompletionOptions,
  LLMClient,
  LogLine,
} from "@browserbasehq/stagehand";
import zodToJsonSchema from "zod-to-json-schema";

type WorkersAIOptions = AiOptions & {
  logger?: (line: LogLine) => void;
};

const DEFAULT_MODEL: string = "@cf/meta/llama-3.3-70b-instruct-fp8-fast";

export class WorkersAIClient extends LLMClient {
  public type = "workers-ai" as const;
  private binding: Ai;
  private options?: WorkersAIOptions;

  constructor(binding: Ai, options?: WorkersAIOptions) {
    super(DEFAULT_MODEL);
    this.binding = binding;
    this.options = options;
  }

  async createChatCompletion<T>({
    options,
  }: CreateChatCompletionOptions): Promise<T> {
    const schema = options.response_model?.schema;

    this.options?.logger?.({ category: "workersai", message: "thinking..." });

    const { response } = (await this.binding.run(
      this.modelName as keyof AiModels,
      {
        messages: options.messages,
        // @ts-ignore — Stagehand tool definitions
        tools: options.tools,
        response_format: schema
          ? { type: "json_schema", json_schema: zodToJsonSchema(schema) }
          : undefined,
        temperature: 0,
      },
      this.options,
    )) as AiTextGenerationOutput;

    this.options?.logger?.({
      category: "workersai",
      message: "completed thinking!",
    });

    return { data: response } as T;
  }
}
