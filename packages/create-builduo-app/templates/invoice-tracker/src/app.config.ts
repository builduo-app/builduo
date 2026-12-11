/**
 * What the app serves. Tools live in src/tools.ts; add modules here as the app grows.
 */
import type { ModuleConfig } from "@builduo/framework";
import tools from "./tools.js";

export interface AppConfig {
  name: string;
  modules: ModuleConfig[];
  features: {
    /** Serve the tools on /mcp (behind the Builduo gateway) */
    mcp: boolean;
    /** Builduo's admin channel: health, tool list, scheduled runs */
    externalApi: boolean;
  };
}

// Feature flags: Builduo reads these.
const features = {
  mcp: true,
  externalApi: true,
};

const modules: ModuleConfig[] = [tools];

const config: AppConfig = {
  name: "invoice-tracker",
  modules,
  features,
};

export default config;
