import { defineModule } from "@buildee/framework";
import { readSheet } from "./services/read-sheet.js";
import { writeSheet } from "./services/write-sheet.js";
import { appendSheet } from "./services/append-sheet.js";

export default defineModule({
  name: "google-sheets",
  description: "Google Sheets API — read, write, and append to spreadsheets",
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
  services: [readSheet, writeSheet, appendSheet],
});
