import { defineModule } from "@buildee/framework";
import { sendEmail } from "./services/send-email.js";
import { readEmail } from "./services/read-email.js";
import { listEmails } from "./services/list-emails.js";
import { searchEmails } from "./services/search-emails.js";

export default defineModule({
  name: "gmail",
  description: "Gmail API — send, read, list, and search emails",
  env: [
    {
      name: "GOOGLE_SERVICE_ACCOUNT_KEY",
      type: "secret",
      description: "Base64-encoded Google service account JSON key",
      required: true,
    },
  ],
  dependencies: [
    { package: "googleapis", version: "^144.0.0" },
  ],
  services: [sendEmail, readEmail, listEmails, searchEmails],
});
