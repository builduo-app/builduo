/**
 * Stagehand + Workers AI scraper helper.
 *
 * Provides a high-level API for AI-powered web scraping using
 * Cloudflare Browser Run (Stagehand) and Workers AI.
 *
 * Requirements:
 *   - `BROWSER` binding (Browser Run)  in wrangler.jsonc
 *   - `AI` binding (Workers AI)        in wrangler.jsonc
 *   - Stagehand only supports Zod v3 schemas (installed as "zod3" alias)
 *
 * Usage:
 *   import { scrape, observe, act, extract } from "../browser-scraper/scraper";
 *   const data = await scrape(env, "https://example.com", async (page) => {
 *     await act(page, 'Click the "Login" button');
 *     return extract(page, "Extract the user profile", z.object({ name: z.string() }));
 *   });
 */
import { Stagehand } from "@browserbasehq/stagehand";
import { endpointURLString } from "@cloudflare/playwright";
import { WorkersAIClient } from "./workers-ai-client";
import type { z as z3 } from "zod3";

// Re-export zod3 so consumers can build schemas with the right version
export { z as z3 } from "zod3";

// ── Types ───────────────────────────────────────────────────────────

/** Minimal env shape required by the scraper. */
export interface ScraperEnv {
  BROWSER: Fetcher;
  AI: Ai;
}

/** The Stagehand page handle exposed to the callback. */
export type ScraperPage = Awaited<ReturnType<Stagehand["init"]>> extends void
  ? Stagehand["page"]
  : Stagehand["page"];

// ── Core helpers ────────────────────────────────────────────────────

/**
 * Open a browser session, navigate to `url`, run `callback`, then close.
 * Returns whatever the callback returns.
 */
export async function scrape<T>(
  env: ScraperEnv,
  url: string,
  callback: (page: ScraperPage, stagehand: Stagehand) => Promise<T>,
): Promise<T> {
  const stagehand = new Stagehand({
    env: "LOCAL",
    localBrowserLaunchOptions: {
      cdpUrl: endpointURLString(env.BROWSER),
    },
    llmClient: new WorkersAIClient(env.AI),
    verbose: 1,
  });

  await stagehand.init();
  const page = stagehand.page;

  try {
    await page.goto(url);
    return await callback(page, stagehand);
  } finally {
    await stagehand.close();
  }
}

/**
 * Use AI to observe the page and return a list of suggested actions.
 */
export async function observe(page: ScraperPage, instruction: string) {
  return page.observe(instruction);
}

/**
 * Use AI to perform a natural-language action on the page.
 */
export async function act(page: ScraperPage, instruction: string) {
  return page.act(instruction);
}

/**
 * Use AI to extract structured data from the page.
 * Pass a Zod v3 schema (import `z3` from this module).
 */
export async function extract<S extends z3.ZodType>(
  page: ScraperPage,
  instruction: string,
  schema: S,
): Promise<z3.infer<S>> {
  return page.extract({ instruction, schema });
}

/**
 * Convenience: navigate, perform a sequence of actions, then extract.
 */
export async function scrapeAndExtract<S extends z3.ZodType>(
  env: ScraperEnv,
  url: string,
  actions: string[],
  extractInstruction: string,
  schema: S,
): Promise<z3.infer<S>> {
  return scrape(env, url, async (page) => {
    for (const instruction of actions) {
      await act(page, instruction);
    }
    return extract(page, extractInstruction, schema);
  });
}
