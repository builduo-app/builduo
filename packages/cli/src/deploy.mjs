/**
 * builduo deploy: ship this folder to Builduo.
 *
 * First deploy: picks the app's slug (its permanent URL, D9: never renamed) and creates the
 * project. Every deploy: checks that the worker builds here (`wrangler deploy --dry-run`, to fail
 * fast), uploads the project files, and Builduo runs the same checks as its own agent (stub scan,
 * typecheck, missing secrets), then builds and deploys the worker from those checked files.
 * Refused when the project changed since your last pull (D27).
 */
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline/promises";
import { spawnSync } from "node:child_process";
import { client } from "./api.mjs";
import { builduoUrl, readLink, writeLink } from "./config.mjs";
import { CliError } from "./errors.mjs";
import { D1_NOT_HOSTED, projectDatabase } from "./database.mjs";
import { createTarGz } from "./tar.mjs";

/** Never uploaded: dependencies, build output, local state, secrets. */
const SKIPPED_DIRS = new Set(["node_modules", ".git", ".wrangler", "dist", ".builduo", ".buildee-ws", ".cache", ".npm", ".pnpm-store"]);
const isEnvFile = (name) => !name.endsWith(".example") && [".env", ".dev.vars"].some((b) => name === b || name.startsWith(`${b}.`));
const sha = (buf) => crypto.createHash("sha256").update(buf).digest("hex");

/** The project files to upload, relative paths, sorted. */
export function projectFiles(dir) {
  const out = [];
  const walk = (abs, rel) => {
    for (const e of fs.readdirSync(abs, { withFileTypes: true })) {
      const childRel = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) {
        if (!SKIPPED_DIRS.has(e.name)) walk(path.join(abs, e.name), childRel);
      } else if (e.isFile() && !isEnvFile(e.name)) {
        const full = path.join(abs, e.name);
        out.push({ path: childRel, content: fs.readFileSync(full), mode: fs.statSync(full).mode & 0o111 ? 0o755 : 0o644 });
      }
    }
  };
  walk(dir, "");
  return out.sort((a, b) => (a.path < b.path ? -1 : 1));
}

function wranglerCommand(dir) {
  if (process.env.BUILDUO_WRANGLER) return { cmd: process.execPath, args: [process.env.BUILDUO_WRANGLER] };
  const local = path.join(dir, "node_modules", ".bin", process.platform === "win32" ? "wrangler.cmd" : "wrangler");
  if (fs.existsSync(local)) return { cmd: local, args: [] };
  return { cmd: process.platform === "win32" ? "npx.cmd" : "npx", args: ["--yes", "wrangler"] };
}

/**
 * Build the worker here first, so a broken build fails in seconds instead of after the upload.
 * Only a check: Builduo builds the deployed worker itself from the files it checked.
 */
function checkBuild(dir, log) {
  const outdir = fs.mkdtempSync(path.join(os.tmpdir(), "builduo-bundle-"));
  const { cmd, args } = wranglerCommand(dir);
  log("Checking that the worker builds…");
  const r = spawnSync(cmd, [...args, "deploy", "--dry-run", "--outdir", outdir], { cwd: dir, encoding: "utf8" });
  if (r.status !== 0) {
    fs.rmSync(outdir, { recursive: true, force: true });
    throw new CliError(`Building the worker failed (wrangler deploy --dry-run):\n${(r.stderr || r.stdout || "").trim().slice(-2000)}`);
  }
  const files = [];
  const walk = (abs, rel) => {
    for (const e of fs.readdirSync(abs, { withFileTypes: true })) {
      const childRel = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) walk(path.join(abs, e.name), childRel);
      else if (e.isFile() && !childRel.endsWith(".map") && childRel !== "README.md") {
        files.push({ path: childRel, content: fs.readFileSync(path.join(abs, e.name)), mode: 0o644 });
      }
    }
  };
  walk(outdir, "");
  fs.rmSync(outdir, { recursive: true, force: true });
  if (!files.some((f) => /\.m?js$/.test(f.path))) throw new CliError("Building the worker produced no JavaScript.");
  return files;
}

async function ask(question, fallback) {
  if (!process.stdin.isTTY) return fallback;
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const answer = (await rl.question(question)).trim();
  rl.close();
  return answer || fallback;
}

function readPackage(dir) {
  try {
    return JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8"));
  } catch {
    return {};
  }
}

/** First deploy: choose the permanent URL and create the project. */
async function createProject(api, url, dir, flags, log) {
  const pkg = readPackage(dir);
  const usesFramework = !!(pkg.dependencies?.["@builduo/framework"] || pkg.devDependencies?.["@builduo/framework"]);
  const kind = flags.byo ? "byo" : usesFramework ? "buildee" : "byo";
  const name = String(flags.name ?? pkg.name ?? path.basename(dir));
  let slug = flags.slug ? String(flags.slug) : "";

  if (!flags.slug) {
    log(`\nFirst deploy of ${name}. Its URL is permanent: it can't be renamed later.`);
    const suggestion = await api.get(`/slug-suggestion?name=${encodeURIComponent(name)}`);
    slug = suggestion.slug;
    log(`  ${suggestion.appUrl}`);
    if (!process.stdin.isTTY && !flags.yes) {
      throw new CliError(`Choose the URL: run \`builduo deploy --slug ${slug}\` (or another slug; it can't change later).`);
    }
    const typed = await ask(`Press Enter to use it, or type another slug: `, slug);
    slug = typed.toLowerCase();
  }
  if (kind === "byo") log(`No @builduo/framework dependency: deploying as a bring-your-own MCP server on ${flags["mcp-path"] ?? "/mcp"}.`);
  const project = await api.post("/projects", {
    name,
    slug,
    kind,
    ...(kind === "byo" && flags["mcp-path"] ? { mcpPath: String(flags["mcp-path"]) } : {}),
  });
  const link = { url, projectId: project.projectId, slug: project.slug ?? slug, kind: project.kind, mcpPath: project.mcpPath ?? "/mcp", revisionId: null, files: {} };
  writeLink(dir, link);
  log(`Created ${project.name ?? name} (${project.predictedUrl ?? project.url ?? slug}).`);
  return link;
}

export async function deploy(dir, flags = {}, log = console.log) {
  if (!fs.existsSync(path.join(dir, "wrangler.jsonc")) && !fs.existsSync(path.join(dir, "wrangler.json"))) {
    throw new CliError("No wrangler.jsonc here. Run builduo deploy in your project's folder.");
  }
  if (projectDatabase(dir) === "d1") throw new CliError(D1_NOT_HOSTED);
  const files = projectFiles(dir);
  const conflicts = files.filter((f) => f.path.endsWith(".remote"));
  if (conflicts.length) {
    throw new CliError(`Finish merging first (then delete these):\n${conflicts.map((f) => `  ${f.path}`).join("\n")}`);
  }

  let link = readLink(dir);
  const url = builduoUrl(flags, link);
  const api = client(url);
  if (!link?.projectId) link = await createProject(api, url, dir, flags, log);

  checkBuild(dir, log);
  const form = new FormData();
  form.append("tree", new Blob([createTarGz(files)], { type: "application/gzip" }), "tree.tar.gz");
  if (link.revisionId) form.append("baseRevisionId", link.revisionId);
  if (flags.message) form.append("message", String(flags.message));
  if (flags["allow-breaking-api"]) form.append("allowBreakingApi", "true");

  log(`Uploading ${files.length} files to ${url}…`);
  let state = await api.upload(`/projects/${link.projectId}/deploy`, form);
  let lastStep = "";
  const pollMs = Number(flags["poll-ms"] ?? 2000);
  for (;;) {
    if (state.step && state.step !== lastStep) {
      log(`  ${state.step}`);
      lastStep = state.step;
    }
    if (state.status === "live" || state.status === "failed") break;
    await new Promise((r) => setTimeout(r, pollMs));
    state = await api.get(`/projects/${link.projectId}/deploys/${state.deployId}`);
  }

  if (state.status === "failed") {
    throw new CliError(`Deploy failed: ${state.error ?? "unknown error"}${state.fix ? `\nWhat to fix: ${state.fix}` : ""}`);
  }

  // The folder now matches the deployed revision: the next deploy is based on it
  writeLink(dir, {
    ...link,
    revisionId: state.revisionId ?? link.revisionId,
    files: Object.fromEntries(files.map((f) => [f.path, sha(f.content)])),
  });
  const connect = state.connect;
  log(`\nLive: ${state.url ?? ""}`);
  if (connect) {
    log(`  MCP URL       ${connect.mcpUrl}`);
    log(`  Add to Claude ${connect.addToClaude}  (paste the MCP URL as a custom connector)`);
    log(`  Add to ChatGPT ${connect.addToChatGPT}`);
    log(`  Claude Code   ${connect.claudeCode}`);
  }
  return state;
}
