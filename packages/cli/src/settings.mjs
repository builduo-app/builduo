/**
 * builduo settings: show the linked project's kind and bring-your-own settings, or change them
 * (--mcp-path, --entry, --build-command; an empty value clears entry and build command).
 */
import { client } from "./api.mjs";
import { builduoUrl, readLink, writeLink } from "./config.mjs";
import { CliError } from "./errors.mjs";
import { requireLink } from "./project.mjs";

export async function settings(dir, flags = {}, log = console.log) {
  const link = flags.project ? null : requireLink(dir);
  const projectId = flags.project ?? link.projectId;
  const api = client(builduoUrl(flags, link));
  const patch = {};
  if (flags["mcp-path"] !== undefined) patch.mcpPath = String(flags["mcp-path"]);
  if (flags.entry !== undefined) patch.entry = flags.entry === true ? null : String(flags.entry) || null;
  if (flags["build-command"] !== undefined) patch.buildCommand = flags["build-command"] === true ? null : String(flags["build-command"]) || null;

  const project = Object.keys(patch).length ? await api.post(`/projects/${projectId}/settings`, patch, "PATCH") : await api.get(`/projects/${projectId}`);
  if (project.kind !== "byo" && Object.keys(patch).length) throw new CliError("Only bring-your-own projects have these settings.");
  log(`kind           ${project.kind}`);
  log(`MCP path       ${project.mcpPath}`);
  if (project.kind === "byo") {
    log(`entry          ${project.entry ?? "(wrangler.jsonc main)"}`);
    log(`build command  ${project.buildCommand ?? "(none)"}`);
  }
  // `builduo dev` serves the same path locally
  const local = readLink(dir);
  if (local && local.mcpPath !== project.mcpPath) writeLink(dir, { ...local, mcpPath: project.mcpPath, kind: project.kind });
  return project;
}
