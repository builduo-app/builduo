#!/usr/bin/env node
// Open-source audit gates (plan 4.4). Exits non-zero when a gate fails.
//
//   node scripts/oss/audit.mjs licenses            every production dependency of the public
//                                                  packages has an Apache-2.0-compatible license
//   node scripts/oss/audit.mjs env <repo-dir>      example env files hold placeholders only
//   node scripts/oss/audit.mjs private <repo-dir>  none of the private patterns (below) in the
//                                                  tree or anywhere in its git history
//
// The private patterns come from the OSS_PRIVATE_PATTERNS env var or a file named by
// OSS_PRIVATE_PATTERNS_FILE, one regular expression per line (# comments allowed), so the names
// they protect are never published.
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { execFileSync } from "node:child_process";

/** The directory holding packages/: v2-projects here, the repository root in the public repo. */
const V2 = (() => {
  let dir = path.dirname(new URL(import.meta.url).pathname);
  while (!fs.existsSync(path.join(dir, "packages", "framework", "package.json"))) {
    if (dir === path.dirname(dir)) throw new Error("audit.mjs: can't find packages/framework above this script");
    dir = path.dirname(dir);
  }
  return dir;
})();

/** The packages the public repository publishes. */
export const PUBLIC_PACKAGES = ["framework", "gateway-auth", "gateway", "cli", "create-buildee-app", "node"];

// ── Licenses ──────────────────────────────────────────────────────

/** Licenses compatible with distributing an Apache-2.0 project that depends on them. */
const ALLOWED = new Set([
  "Apache-2.0", "MIT", "MIT-0", "ISC", "BSD-2-Clause", "BSD-3-Clause", "0BSD", "Unlicense",
  "CC0-1.0", "CC-BY-4.0", "BlueOak-1.0.0", "Python-2.0", "Zlib", "WTFPL",
  // Weak, file-level copyleft: fine to depend on unmodified (not to copy its files into ours)
  "MPL-2.0",
]);

function licenseOf(pkg) {
  const raw = pkg.license ?? (Array.isArray(pkg.licenses) ? pkg.licenses.map((l) => l.type ?? l).join(" OR ") : undefined);
  return typeof raw === "object" && raw ? raw.type : raw;
}

/** Whether an SPDX expression is acceptable: OR needs one allowed side, AND needs all. */
export function licenseAllowed(expr) {
  if (!expr || typeof expr !== "string") return false;
  const e = expr.trim().replace(/^\((.*)\)$/, "$1");
  if (/\s+OR\s+/i.test(e)) return e.split(/\s+OR\s+/i).some(licenseAllowed);
  if (/\s+AND\s+/i.test(e)) return e.split(/\s+AND\s+/i).every(licenseAllowed);
  return ALLOWED.has(e.replace(/\+$/, ""));
}

function findPackageJson(fromDir, name) {
  const req = createRequire(path.join(fromDir, "package.json"));
  try {
    return req.resolve(`${name}/package.json`);
  } catch {
    // Packages whose "exports" hide package.json: walk up from the main entry
    try {
      let dir = path.dirname(req.resolve(name));
      while (dir !== path.dirname(dir)) {
        const candidate = path.join(dir, "package.json");
        if (fs.existsSync(candidate) && JSON.parse(fs.readFileSync(candidate, "utf8")).name === name) return candidate;
        dir = path.dirname(dir);
      }
    } catch {}
  }
  return null;
}

function checkLicenses() {
  const seen = new Map(); // "name@version" -> license
  const problems = [];
  const visit = (pkgJsonPath, chain) => {
    const pkg = JSON.parse(fs.readFileSync(pkgJsonPath, "utf8"));
    const id = `${pkg.name}@${pkg.version}`;
    if (seen.has(id)) return;
    const license = licenseOf(pkg);
    seen.set(id, license);
    if (chain.length > 0 && !licenseAllowed(license)) problems.push(`${id}: ${license ?? "no license field"} (via ${chain.join(" > ")})`);
    const dir = path.dirname(fs.realpathSync(pkgJsonPath));
    for (const dep of Object.keys({ ...pkg.dependencies, ...pkg.optionalDependencies })) {
      const found = findPackageJson(dir, dep);
      if (!found) {
        if (!(pkg.optionalDependencies ?? {})[dep]) problems.push(`${dep}: not installed (needed by ${id}); run pnpm install first`);
        continue;
      }
      visit(found, [...chain, pkg.name]);
    }
  };
  for (const p of PUBLIC_PACKAGES) {
    const own = JSON.parse(fs.readFileSync(path.join(V2, "packages", p, "package.json"), "utf8"));
    if (own.license !== "Apache-2.0") problems.push(`${own.name}: its own license is ${own.license}, not Apache-2.0`);
    visit(path.join(V2, "packages", p, "package.json"), []);
  }
  if (process.env.AUDIT_VERBOSE) for (const [id, l] of seen) console.log(`  ${id}  ${l}`);
  console.log(`Checked ${seen.size - PUBLIC_PACKAGES.length} production dependencies of ${PUBLIC_PACKAGES.length} packages.`);
  return problems;
}

// ── Example env files ─────────────────────────────────────────────

const PLACEHOLDER_MARKER = /your|example|placeholder|changeme|replace|xxx|\.\.\.|<[^>]+>|\{\{[^}]+\}\}|dbname|user:password@|at-least/i;
const LOCAL_URL = /^[a-z]+:\/\/([^@/]*@)?(localhost|127\.0\.0\.1)([:/].*)?$/i;
const SIMPLE_VALUE = /^(|true|false|\d+|[a-z][a-z0-9-]*)$/;
const EXAMPLE_FILE = /(^|\/)(\.?dev\.vars\.example|\.env\.[a-z.]*example|[^/]*\.env\.example|\.env\.example)$/;

export function envProblems(file, text) {
  const problems = [];
  text.split("\n").forEach((line, i) => {
    const m = /^\s*(export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (!m) return;
    const value = m[3].trim().replace(/^["'](.*)["']$/, "$1");
    // Empty values, lower-case words (worker names), local URLs and obvious placeholders are fine
    const ok = SIMPLE_VALUE.test(value) || LOCAL_URL.test(value) || PLACEHOLDER_MARKER.test(value);
    if (!ok) problems.push(`${file}:${i + 1}: ${m[2]} has a value that isn't a placeholder`);
  });
  return problems;
}

function checkEnv(repo) {
  const files = execFileSync("git", ["-C", repo, "ls-files"], { encoding: "utf8" }).split("\n").filter((f) => EXAMPLE_FILE.test(f));
  const problems = files.flatMap((f) => envProblems(f, fs.readFileSync(path.join(repo, f), "utf8")));
  console.log(`Checked ${files.length} example env files.`);
  return problems;
}

// ── Builduo-private names ─────────────────────────────────────────

/**
 * Names that must not appear in the public repository. Kept out of this (published) file: the
 * list itself would name the infrastructure it protects. Builduo's list is
 * scripts/oss/private-patterns.txt in the private monorepo (OSS_PRIVATE_PATTERNS_FILE).
 */
function extraPatterns() {
  const lines = [
    ...(process.env.OSS_PRIVATE_PATTERNS ?? "").split("\n"),
    ...(process.env.OSS_PRIVATE_PATTERNS_FILE ? fs.readFileSync(process.env.OSS_PRIVATE_PATTERNS_FILE, "utf8").split("\n") : []),
  ];
  return lines.map((l) => l.trim()).filter((l) => l && !l.startsWith("#")).map((l) => new RegExp(l, "i"));
}

function checkPrivate(repo) {
  const patterns = extraPatterns();
  if (!patterns.length) return ["no private patterns given: set OSS_PRIVATE_PATTERNS_FILE"];
  const problems = [];
  // Every version of every file in the history, plus commit metadata (messages, authors)
  const log = execFileSync("git", ["-C", repo, "log", "--all", "-p", "--format=commit %H%nAuthor: %an <%ae>%nCommitter: %cn <%ce>%n%B"], {
    encoding: "utf8",
    maxBuffer: 1024 * 1024 * 1024,
  });
  let commit = "";
  for (const line of log.split("\n")) {
    if (line.startsWith("commit ")) commit = line.slice(7, 19);
    for (const re of patterns) {
      if (re.test(line)) {
        problems.push(`${commit}: ${re} in: ${line.trim().slice(0, 160)}`);
        break;
      }
    }
    if (problems.length >= 200) break;
  }
  console.log(`Searched the history of ${repo} for ${patterns.length} private patterns.`);
  return problems;
}

// ── Main ──────────────────────────────────────────────────────────

if (process.argv[1] === new URL(import.meta.url).pathname) {
  const [cmd, repo = "."] = process.argv.slice(2);
  const run = { licenses: () => checkLicenses(), env: () => checkEnv(path.resolve(repo)), private: () => checkPrivate(path.resolve(repo)) }[cmd];
  if (!run) {
    console.error("usage: audit.mjs licenses | env <repo-dir> | private <repo-dir>");
    process.exit(2);
  }
  const problems = run();
  for (const p of problems) console.error(`  ✗ ${p}`);
  console.log(problems.length ? `FAILED: ${problems.length} problem(s)` : "OK");
  process.exit(problems.length ? 1 : 0);
}
