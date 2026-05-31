import { Bot, Api } from "grammy";
import { ServiceError } from "@buildee/framework";

/**
 * Create a grammY Api instance for calling Telegram Bot API methods.
 * @param env - Cloudflare env bindings (must contain TELEGRAM_BOT_TOKEN)
 * @returns A grammY Api instance
 * @throws ServiceError if the token is missing
 */
export function createApi(env: Record<string, unknown>): Api {
  const token = env.TELEGRAM_BOT_TOKEN;
  if (!token || typeof token !== "string") {
    throw new ServiceError(
      "CONFIG_ERROR",
      "TELEGRAM_BOT_TOKEN is not configured",
      500,
    );
  }
  return new Api(token);
}

/**
 * Create a grammY Bot instance for handling webhook updates.
 * @param env - Cloudflare env bindings (must contain TELEGRAM_BOT_TOKEN)
 * @returns A grammY Bot instance
 * @throws ServiceError if the token is missing
 */
export function createBot(env: Record<string, unknown>): Bot {
  const token = env.TELEGRAM_BOT_TOKEN;
  if (!token || typeof token !== "string") {
    throw new ServiceError(
      "CONFIG_ERROR",
      "TELEGRAM_BOT_TOKEN is not configured",
      500,
    );
  }
  return new Bot(token);
}
