/**
 * Worker entry point: wires src/app.config.ts into a Hono app. You rarely edit this file;
 * tools go in src/tools.ts.
 */
import { AppBuilder } from "@builduo/framework";
import config from "./app.config.js";

const { app, scheduled, queue } = new AppBuilder().build({
  name: config.name,
  modules: config.modules,
  pages: config.pages,
  features: config.features,
});

export default {
  fetch: app.fetch,
  scheduled,
  queue,
};
