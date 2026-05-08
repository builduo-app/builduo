import { defineModule } from "@buildee/framework";
import { createEvent } from "./services/create-event.js";
import { listEvents } from "./services/list-events.js";
import { updateEvent } from "./services/update-event.js";
import { deleteEvent } from "./services/delete-event.js";

export default defineModule({
  name: "google-calendar",
  description: "Google Calendar API — create, list, update, and delete calendar events",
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
  services: [createEvent, listEvents, updateEvent, deleteEvent],
});
