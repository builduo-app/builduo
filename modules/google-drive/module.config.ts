import { defineModule } from "@buildee/framework";
import { listFiles } from "./services/list-files.js";
import { uploadFile } from "./services/upload-file.js";
import { downloadFile } from "./services/download-file.js";
import { createFolder } from "./services/create-folder.js";
import { searchFiles } from "./services/search-files.js";

export default defineModule({
  name: "google-drive",
  description: "Google Drive API — list, upload, download, create folders, and search files",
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
  services: [listFiles, uploadFile, downloadFile, createFolder, searchFiles],
});
