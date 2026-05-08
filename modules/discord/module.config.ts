import { defineModule } from "@buildee/framework";
import { sendMessage } from "./services/send-message.js";
import { createThread } from "./services/create-thread.js";

export default defineModule({
  name: "discord",
  description:
    "Discord webhook integration — send messages and create forum threads via Discord webhooks",
  env: [
    {
      name: "DISCORD_WEBHOOK_URL",
      type: "secret",
      description: "Full Discord webhook URL",
      required: true,
    },
  ],
  dependencies: [],
  services: [sendMessage, createThread],
});
