/**
 * MCP App HTML Generator
 *
 * Returns the pre-built single-file HTML (produced by `npm run build:mcp-app`)
 * with the tool name injected into the <title> tag.
 *
 * The UI source lives in src/mcp-app-ui/ as modular TypeScript/CSS files.
 * Vite + vite-plugin-singlefile bundles everything into dist-mcp-app/entry.html,
 * then a post-build script writes src/mcp-app-bundle.ts exporting it as a string.
 *
 * To rebuild after UI changes: `npm run build:mcp-app`
 */

import { MCP_APP_HTML } from "./mcp-app-bundle.js";

/**
 * Generate the MCP App HTML with the tool name injected.
 *
 * @param toolName - The MCP tool name (used for the page title)
 */
export function generateMcpAppHtml(toolName: string): string {
  return MCP_APP_HTML.replace(/<title>.*?<\/title>/, `<title>${escapeHtml(toolName)}</title>`);
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}
