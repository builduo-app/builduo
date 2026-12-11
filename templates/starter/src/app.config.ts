/**
 * Application Configuration
 *
 * This is the single file that defines what your application does.
 * The main app can modify this file programmatically — it's a plain
 * TypeScript object with known keys. The runtime (index.tsx) reads
 * this config and wires everything up automatically.
 *
 * To add a module: add an entry to the `modules` array.
 * To toggle features: flip booleans in `features`.
 *
 * People use the app's tools from Claude/ChatGPT through the Builduo gateway, which signs who
 * they are (ctx.user, ctx.tenant). The app has no accounts or login of its own, and only needs a
 * database when its tools store data.
 */

import type { ModuleConfig } from "@builduo/framework";
import tools from "./tools.js";

// ── Module Imports ──────────────────────────────────────────────────
// Each module is imported here and listed in the modules array below.
// The scaffold and install scripts append to this section automatically.

// ── Configuration ───────────────────────────────────────────────────

export interface AppConfig {
  /** Display name for the application */
  name: string;

  /** Modules to register with the framework */
  modules: ModuleConfig[];

  /** Feature flags — toggle entire subsystems on/off */
  features: {
    /** Mount the /mcp endpoint (behind the Builduo gateway) */
    mcp: boolean;
    /** Mount /api/external/* routes (Builduo's admin channel) */
    externalApi: boolean;
  };
}

// Feature flags — Builduo may rewrite these per project.
const features = {
  mcp: true,
  externalApi: true,
};

// src/tools.ts (tool() definitions) comes first; modules are added after it.
const modules: ModuleConfig[] = [tools];

const config: AppConfig = {
  name: "my-builduo-app",

  modules,

  features,
};

export default config;
