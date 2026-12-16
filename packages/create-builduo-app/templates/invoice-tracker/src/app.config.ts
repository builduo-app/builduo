/**
 * What the app serves. Tools live in src/tools.ts, pages in src/pages.tsx; add modules here as
 * the app grows.
 */
import type { ModuleConfig, PageDefinition } from "@builduo/framework";
import tools from "./tools.js";
import pages from "./pages.js";

export interface AppConfig {
  name: string;
  modules: ModuleConfig[];
  /** Public HTML pages (page({...})), outside /api and /mcp */
  pages: PageDefinition[];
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
  pages,
  features,
};

export default config;
