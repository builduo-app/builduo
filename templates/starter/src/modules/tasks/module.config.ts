import { defineModule } from "@buildee/framework";
import { createTask } from "./services/create-task.js";
import { listTasks } from "./services/list-tasks.js";
import { syncTasks } from "./services/sync-tasks.js";
import { exportReport } from "./services/export-report.js";
import { liveUpdates } from "./services/live-updates.js";

export default defineModule({
  name: "tasks",
  description: "Task management module — demonstrates all exposure types",
  env: [
    {
      name: "TASKS_API_KEY",
      type: "secret",
      description: "API key for the external tasks provider",
      required: false,
    },
  ],
  dependencies: [
    { package: "date-fns", version: "^3.0.0" },
  ],
  services: [createTask, listTasks, syncTasks, exportReport, liveUpdates],
});
