#!/usr/bin/env node
// builduo-node [entry] [--port 8788] [--host 127.0.0.1]
// Runs a Builduo app's worker entry (default src/index.ts) on Node. Settings come from env vars:
// see the README, or use `node --env-file=.env node_modules/.bin/builduo-node`.
import path from "node:path";
import { pathToFileURL } from "node:url";
import { register } from "tsx/esm/api";

const args = process.argv.slice(2);
const flag = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] ? args.splice(i, 2)[1] : fallback;
};
const port = Number(flag("port", process.env.PORT ?? 8788));
const hostname = flag("host", process.env.HOST ?? "127.0.0.1");
const entry = path.resolve(args[0] ?? "src/index.ts");

register();
const { serve, optionsFromEnv } = await import("../dist/index.js").catch(() => import("../src/index.ts"));
const mod = await import(pathToFileURL(entry).href);
const worker = mod.default;
if (!worker || typeof worker.fetch !== "function") {
  console.error(`${entry} has no default export with a fetch handler (a Builduo app's src/index.ts)`);
  process.exit(1);
}
if (!process.env.BUILDUO_GATEWAY_SECRET) {
  console.warn("BUILDUO_GATEWAY_SECRET isn't set: /mcp will refuse every call. Set the secret shared with your gateway.");
}
const { url, close } = await serve(worker, { ...optionsFromEnv(process.env), port, hostname });
console.log(`Builduo app on ${url} (MCP at /mcp, behind your gateway). Ctrl+C to stop.`);
const stop = () => close().then(() => process.exit(0));
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
