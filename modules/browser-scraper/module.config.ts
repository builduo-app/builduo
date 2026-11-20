import { defineModule } from "@buildee/framework";

/**
 * Library-only module: import the helpers from "./scraper" in your own services.
 * Needs the BROWSER (Browser Rendering) and AI (Workers AI) bindings in wrangler.jsonc.
 */
export default defineModule({
  name: "browser-scraper",
  description: "AI-powered web scraping helpers (Stagehand + Browser Rendering + Workers AI)",
  env: [],
  dependencies: [
    { package: "@browserbasehq/stagehand", version: "2.5" },
    { package: "@cloudflare/playwright", version: "^1.3.0" },
  ],
  services: [],
});
