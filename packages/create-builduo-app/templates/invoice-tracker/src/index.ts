/**
 * Worker entry point: wires src/app.config.ts into a Hono app. You rarely edit this file;
 * tools go in src/tools.ts.
 */
import { AppBuilder } from "@buildee/framework";
import config from "./app.config.js";

const { app, scheduled, queue } = new AppBuilder().build({
  name: config.name,
  modules: config.modules,
  features: config.features,
});

app.get("/", (c) => c.text(`${config.name}: an MCP server. Connect your client to /mcp.`));

export default {
  fetch: app.fetch,
  scheduled,
  queue,
};
