import { defineModule } from "@builduo/framework";
import { handleWebhook } from "./services/handle-webhook.js";
import { sendMessage } from "./services/send-message.js";
import { setWebhook } from "./services/set-webhook.js";
import { getWebhookInfo } from "./services/get-webhook-info.js";
import { deleteWebhook } from "./services/delete-webhook.js";

export default defineModule({
  name: "telegram",
  description:
    "Telegram Bot API — receive webhooks, send messages, and manage webhook configuration via grammY",
  env: [
    {
      name: "TELEGRAM_BOT_TOKEN",
      type: "secret",
      description: "Telegram Bot API token from BotFather",
      required: true,
    },
    {
      name: "TELEGRAM_WEBHOOK_SECRET",
      type: "secret",
      description:
        "Secret token for validating incoming webhook requests from Telegram",
      required: true,
    },
  ],
  dependencies: ["grammy"],
  services: [handleWebhook, sendMessage, setWebhook, getWebhookInfo, deleteWebhook],
});
