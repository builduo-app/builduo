import { defineModule } from "@buildee/framework";
import { createDoc } from "./services/create-doc.js";
import { readDoc } from "./services/read-doc.js";
import { updateDoc } from "./services/update-doc.js";

export default defineModule({
  name: "google-docs",
  description: "Google Docs API — create, read, and update documents",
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
  services: [createDoc, readDoc, updateDoc],
});
