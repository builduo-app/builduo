import { ServiceError } from "@builduo/framework";

/**
 * Minimal type for the Discord message object returned by the Execute Webhook API
 * when `?wait=true` is appended.
 */
export interface DiscordMessage {
  id: string;
  channel_id: string;
}

/**
 * Execute a Discord webhook request.
 *
 * Reads `DISCORD_WEBHOOK_URL` from env, appends `?wait=true`,
 * sends a JSON POST, and handles error responses.
 *
 * @param env  - Cloudflare env bindings (must contain DISCORD_WEBHOOK_URL)
 * @param body - JSON-serializable webhook payload
 * @param queryParams - Optional extra query parameters (e.g. thread_id)
 * @returns The Discord message object from the response
 * @throws ServiceError with code CONFIG_ERROR if DISCORD_WEBHOOK_URL is missing
 * @throws ServiceError with code DISCORD_API_ERROR on non-2xx responses
 * @throws ServiceError with code DISCORD_NETWORK_ERROR on fetch failures
 */
export async function executeWebhook(
  env: Record<string, string>,
  body: Record<string, unknown>,
  queryParams?: Record<string, string>,
): Promise<DiscordMessage> {
  const webhookUrl = env.DISCORD_WEBHOOK_URL;
  if (!webhookUrl) {
    throw new ServiceError(
      "CONFIG_ERROR",
      "DISCORD_WEBHOOK_URL is not configured",
      500,
    );
  }

  // Append ?wait=true while preserving any existing query params
  const url = new URL(webhookUrl);
  url.searchParams.set("wait", "true");

  // Add any extra query params (e.g. thread_id)
  if (queryParams) {
    for (const [key, value] of Object.entries(queryParams)) {
      url.searchParams.set(key, value);
    }
  }

  let response: Response;
  try {
    response = await fetch(url.toString(), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  } catch (error) {
    throw new ServiceError(
      "DISCORD_NETWORK_ERROR",
      error instanceof Error ? error.message : "Network error calling Discord API",
      502,
    );
  }

  if (!response.ok) {
    const errorBody = (await response.json()) as { message?: string };
    throw new ServiceError(
      "DISCORD_API_ERROR",
      errorBody.message ?? "Unknown Discord API error",
      response.status,
    );
  }

  return (await response.json()) as DiscordMessage;
}
