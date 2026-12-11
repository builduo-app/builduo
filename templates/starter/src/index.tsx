/**
 * Worker Entry Point
 *
 * This file is pure runtime plumbing — it reads app.config.ts and wires
 * everything up via the framework's AppBuilder. You should rarely need
 * to edit this file directly.
 *
 * To change application behaviour, edit src/app.config.ts instead.
 */

import { AppBuilder } from "@builduo/framework";
import { renderer } from "./renderer";
import appConfig from "./app.config.js";

// ── Build the App ───────────────────────────────────────────────────

const { app, scheduled, queue } = new AppBuilder().build({
  name: appConfig.name,
  modules: appConfig.modules,
  features: appConfig.features,
  renderer,
});

// ── Landing Page ────────────────────────────────────────────────────

app.get("/", (c) => c.render(<h1>Hello!</h1>));

// ── Worker Exports ──────────────────────────────────────────────────

export default {
  fetch: app.fetch,
  scheduled,
  queue,
};
