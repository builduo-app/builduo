/**
 * buildee link / pull (D27). Builduo's stored tree is canonical; each revision has an id. link
 * downloads the current revision into a folder; pull brings the folder up to date. Nothing is
 * merged automatically: a file changed on both sides keeps your version and gets the remote one
 * next to it as `<file>.remote`.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { client } from "./api.mjs";
import { builduoUrl, readLink, writeLink } from "./config.mjs";
import { CliError } from "./errors.mjs";

const sha = (buf) => crypto.createHash("sha256").update(buf).digest("hex");

function safePath(dir, rel) {
  const abs = path.resolve(dir, rel);
  if (!abs.startsWith(path.resolve(dir) + path.sep) || rel.split(/[\\/]/).includes(".buildee")) {
    throw new CliError(`Refusing to write outside the project: ${rel}`);
  }
  return abs;
}

function localHash(dir, rel) {
  try {
    return sha(fs.readFileSync(safePath(dir, rel)));
  } catch (err) {
    if (err instanceof CliError) throw err;
    return null;
  }
}

function writeFile(dir, file, rel = file.path) {
  const abs = safePath(dir, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, Buffer.from(file.content, "base64"), { mode: file.executable ? 0o755 : 0o644 });
}

async function fetchSource(api, projectId) {
  try {
    return await api.get(`/projects/${projectId}/source`);
  } catch (err) {
    if (/no deployed code yet/i.test(err.message)) return { revisionId: null, files: [] };
    throw err;
  }
}

/** The linked project, or a clear error. */
export function requireLink(dir) {
  const link = readLink(dir);
  if (!link?.projectId) throw new CliError("This folder isn't linked to a Builduo project. Run `buildee link <projectId>`.");
  return link;
}

export async function linkProject(dir, projectId, flags = {}, log = console.log) {
  const url = builduoUrl(flags);
  const api = client(url);
  if (!projectId) {
    const { projects } = await api.get("/projects");
    if (!projects?.length) throw new CliError("You have no Builduo projects yet. Create one with `buildee deploy` or from Claude.");
    throw new CliError(
      `Which project? Run \`buildee link <projectId>\` with one of:\n${projects.map((p) => `  ${p.projectId}  ${p.name ?? ""}  ${p.url ?? ""}`).join("\n")}`,
    );
  }
  const project = await api.get(`/projects/${projectId}`);
  const source = await fetchSource(api, projectId);

  const conflicts = source.files.filter((f) => {
    const local = localHash(dir, f.path);
    return local !== null && local !== sha(Buffer.from(f.content, "base64"));
  });
  if (conflicts.length && !flags.force) {
    throw new CliError(
      `These files already exist here with different content:\n${conflicts.map((f) => `  ${f.path}`).join("\n")}\nLink into an empty folder, or pass --force to overwrite them.`,
    );
  }
  for (const f of source.files) writeFile(dir, f);
  writeLink(dir, {
    url,
    projectId: project.projectId,
    slug: project.slug ?? null,
    kind: project.kind ?? "buildee",
    mcpPath: project.mcpPath ?? "/mcp",
    revisionId: source.revisionId,
    files: Object.fromEntries(source.files.map((f) => [f.path, sha(Buffer.from(f.content, "base64"))])),
  });
  log(
    source.revisionId
      ? `Linked to ${project.name ?? project.projectId} (${project.url ?? "not live yet"}). Downloaded ${source.files.length} files at revision ${source.revisionId}.`
      : `Linked to ${project.name ?? project.projectId}. It has no deployed code yet.`,
  );
  return { project, revisionId: source.revisionId, files: source.files.length };
}

export async function pull(dir, flags = {}, log = console.log) {
  const link = requireLink(dir);
  const api = client(builduoUrl(flags, link));
  const source = await fetchSource(api, link.projectId);
  if (source.revisionId === link.revisionId) {
    log(`Already up to date (revision ${link.revisionId ?? "none"}).`);
    return { updated: [], conflicts: [], deleted: [] };
  }

  const base = link.files ?? {};
  const remote = new Map(source.files.map((f) => [f.path, f]));
  const updated = [];
  const conflicts = [];
  const deleted = [];
  const kept = [];

  for (const f of source.files) {
    const remoteHash = sha(Buffer.from(f.content, "base64"));
    const local = localHash(dir, f.path);
    const before = base[f.path] ?? null;
    if (local === remoteHash) continue;
    if (local === null || local === before) {
      writeFile(dir, f);
      updated.push(f.path);
    } else if (remoteHash !== before) {
      writeFile(dir, f, `${f.path}.remote`);
      conflicts.push(f.path);
    }
  }
  for (const [rel, before] of Object.entries(base)) {
    if (remote.has(rel)) continue;
    const local = localHash(dir, rel);
    if (local === null) continue;
    if (local === before) {
      fs.rmSync(safePath(dir, rel));
      deleted.push(rel);
    } else {
      kept.push(rel);
    }
  }

  writeLink(dir, {
    ...link,
    revisionId: source.revisionId,
    files: Object.fromEntries(source.files.map((f) => [f.path, sha(Buffer.from(f.content, "base64"))])),
  });

  log(`Pulled revision ${source.revisionId}: ${updated.length} updated, ${deleted.length} deleted.`);
  for (const p of updated) log(`  updated  ${p}`);
  for (const p of deleted) log(`  deleted  ${p}`);
  if (kept.length) log(`Deleted on Builduo but changed here (kept yours):\n${kept.map((p) => `  ${p}`).join("\n")}`);
  if (conflicts.length) {
    log(
      `Changed both here and on Builduo (your version kept; theirs saved as <file>.remote):\n${conflicts.map((p) => `  ${p}`).join("\n")}\nMerge them, delete the .remote files, then deploy.`,
    );
  }
  return { updated, conflicts, deleted, kept };
}
