/**
 * Application Configuration
 *
 * This is the single file that defines what your application does.
 * The main app can modify this file programmatically — it's a plain
 * TypeScript object with known keys. The runtime (index.tsx) reads
 * this config and wires everything up automatically.
 *
 * To add a module:  add an entry to the `modules` array.
 * To change the AI: edit the `orchestrator` section.
 * To toggle features: flip booleans in `features`.
 */

import type { ModuleConfig } from "@buildee/framework";

// ── Module Imports ──────────────────────────────────────────────────
// Each module is imported here and listed in the modules array below.
// The scaffold and install scripts append to this section automatically.

import tasksModule from "./modules/tasks/module.config.js";
import rbacModule from "./modules/rbac/module.config.js";
import externalModule from "./modules/external/module.config.js";
import mainTelegramModule from "./modules/main-telegram/module.config.js";

// ── Configuration ───────────────────────────────────────────────────

export interface AppConfig {
  /** Display name for the application */
  name: string;

  /** Modules to register with the framework */
  modules: ModuleConfig[];

  /** AI orchestrator settings */
  orchestrator: {
    /** System prompt prepended to every AI conversation */
    systemPrompt: string;
    /** Workers AI model identifier */
    model: string;
    /** Max tool-call rounds before forcing a text response */
    maxToolRounds: number;
  };

  /** Feature flags — toggle entire subsystems on/off */
  features: {
    /** Mount the /mcp endpoint (MCP tool server with OAuth) */
    mcp: boolean;
    /** Mount /api/external/* routes (JWKS-authenticated external API) */
    externalApi: boolean;
    /** Mount /chat WebSocket endpoint (AI orchestrator) */
    chat: boolean;
    /** Mount /api/auth/* and auth pages (/login, /signup) */
    auth: boolean;
  };
}

const config: AppConfig = {
  name: "buildee",

  modules: [
    tasksModule,
    rbacModule,
    externalModule,
    mainTelegramModule,
  ],

  orchestrator: {
    systemPrompt: [
      "You are a helpful AI assistant for this application.",
      "You have access to tools that can help you accomplish tasks.",
      "Use them when appropriate to fulfill user requests.",
      "Be concise and helpful in your responses.",
    ].join("\n"),
    model: "@cf/meta/llama-3.1-70b-instruct",
    maxToolRounds: 10,
  },

  features: {
    mcp: true,
    externalApi: true,
    chat: true,
    auth: true,
  },
};

export default config;
