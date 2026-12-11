#!/usr/bin/env node
/**
 * `pnpm run version` in the public repository (the release workflow's version step).
 *
 * `changeset version`, then the templates' @builduo/* ranges follow the new versions. A project
 * made from a template must install the versions released with it: on 0.x a caret range doesn't
 * reach the next minor (^0.1.0 never installs 0.2.0). When the ranges have to move,
 * create-builduo-app gets a patch changeset first, so the corrected template is published too.
 *
 *   node scripts/version.mjs [repo-root]      (default: the current directory)
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const ROOT = path.resolve(process.argv[2] ?? ".");
const CREATE = "create-builduo-app";

/** The range a template uses for a released version: ^0.M.0 on 0.x, ^M.0.0 from 1.0 on. */
export function rangeFor(version) {
  const [major, minor] = version.split(/[.-]/).map(Number);
  return major === 0 ? `^0.${minor}.0` : `^${major}.0.0`;
}

/** package.json files of the templates create-builduo-app and the starter ship. */
function templateManifests() {
  const out = [];
  const templates = path.join(ROOT, "packages", CREATE, "templates");
  if (fs.existsSync(templates)) {
    for (const t of fs.readdirSync(templates)) {
      const f = path.join(templates, t, "package.json");
      if (fs.existsSync(f)) out.push(f);
    }
  }
  const starter = path.join(ROOT, "templates", "starter", "package.json");
  if (fs.existsSync(starter)) out.push(starter);
  return out;
}

/** Each @builduo/* dependency of a manifest whose range doesn't match `versions`, with the range it should have. */
export function staleRanges(manifest, versions) {
  const pkg = JSON.parse(fs.readFileSync(manifest, "utf8"));
  const stale = [];
  for (const field of ["dependencies", "devDependencies", "peerDependencies"]) {
    for (const [name, range] of Object.entries(pkg[field] ?? {})) {
      if (!versions[name] || range.startsWith("workspace:")) continue;
      const want = rangeFor(versions[name]);
      if (range !== want) stale.push({ name, range, want });
    }
  }
  return stale;
}

/** Rewrites the ranges in place, keeping the file's formatting. */
export function applyRanges(manifest, stale) {
  let text = fs.readFileSync(manifest, "utf8");
  for (const { name, range, want } of stale) {
    text = text.split(`"${name}": "${range}"`).join(`"${name}": "${want}"`);
  }
  fs.writeFileSync(manifest, text);
}

function currentVersions() {
  const versions = {};
  for (const dir of fs.readdirSync(path.join(ROOT, "packages"))) {
    const f = path.join(ROOT, "packages", dir, "package.json");
    if (!fs.existsSync(f)) continue;
    const pkg = JSON.parse(fs.readFileSync(f, "utf8"));
    versions[pkg.name] = pkg.version;
  }
  return versions;
}

function changeset(args) {
  execFileSync("pnpm", ["exec", "changeset", ...args], { cwd: ROOT, stdio: ["ignore", "inherit", "inherit"] });
}

function main() {
  // What `changeset version` is about to do
  const planFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "builduo-plan-")), "plan.json");
  changeset(["status", `--output=${planFile}`]);
  const plan = JSON.parse(fs.readFileSync(planFile, "utf8"));
  const next = currentVersions();
  for (const r of plan.releases) next[r.name] = r.newVersion;

  const moving = templateManifests().flatMap((m) => staleRanges(m, next).map((s) => ({ ...s, manifest: m })));
  const createReleases = plan.releases.some((r) => r.name === CREATE && r.type !== "none");
  if (moving.length && !createReleases) {
    const names = [...new Set(moving.map((s) => `${s.name} ${s.want}`))].join(", ");
    fs.writeFileSync(
      path.join(ROOT, ".changeset", "template-ranges.md"),
      `---\n"${CREATE}": patch\n---\n\nNew projects use ${names}.\n`,
    );
    console.log(`Added a ${CREATE} patch changeset: its templates move to ${names}`);
  }

  changeset(["version"]);

  // The versions written, not the plan's, in case they differ
  const released = currentVersions();
  for (const m of templateManifests()) {
    const stale = staleRanges(m, released);
    if (stale.length) {
      applyRanges(m, stale);
      console.log(`${path.relative(ROOT, m)}: ${stale.map((s) => `${s.name} ${s.want}`).join(", ")}`);
    }
  }
}

if (import.meta.url === `file://${process.argv[1]}`) main();
