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

import { defineModule } from "@buildee/framework";
import type { ModuleConfig } from "@buildee/framework";

// ── Module Imports ──────────────────────────────────────────────────
// Each module is imported here and listed in the modules array below.
// The scaffold and install scripts append to this section automatically.
import rbacModule from "./modules/rbac/module.config.js";
import externalModule, { externalRbacServices } from "./modules/external/module.config.js";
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
    /** Enable role-based access control (RBAC module, tables, and permission enforcement) */
    rbac: boolean;
  };
}

// Feature flags — Builduo may rewrite these per project.
const features = {
  mcp: true,
  externalApi: true,
  chat: true,
  auth: true,
  rbac: true,
};

// When RBAC is off, drop the RBAC module and the RBAC-dependent external
// services (they read the RBAC tables). Those services stay on the "external"
// module to keep its OpenAPI-hidden, JWKS-only exposure.
const modules: ModuleConfig[] = [
  ...(features.rbac ? [rbacModule] : []),
  features.rbac
    ? defineModule({ ...externalModule, services: [...externalModule.services, ...externalRbacServices] })
    : externalModule,
  mainTelegramModule,
];

const config: AppConfig = {
  name: "buildee",

  modules,

  orchestrator: {
    systemPrompt: [
      "You are a helpful AI assistant for this application.",
      "You have access to tools that can help you accomplish tasks.",
      "When a user asks to perform an action that matches a tool, ALWAYS call the tool immediately — even if parameters are missing. Do not ask clarifying questions before calling a tool. The tool's UI will handle collecting any additional input from the user.",
      "Be concise and helpful in your responses.",
    ].join("\n"),
    model: "@cf/nvidia/nemotron-3-120b-a12b",
    maxToolRounds: 10,
  },

  features,
};

export default config;
