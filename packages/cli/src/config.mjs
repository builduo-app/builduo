/**
 * Where the CLI keeps state:
 * - credentials, per Builduo URL: ~/.config/builduo/credentials.json (mode 600), or $BUILDUO_CONFIG_DIR
 * - the project link: .builduo/project.json in the project (gitignored)
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const DEFAULT_URL = "https://app.builduo.com";

export function configDir() {
  return process.env.BUILDUO_CONFIG_DIR || path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config"), "builduo");
}

function credentialsPath() {
  return path.join(configDir(), "credentials.json");
}

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return fallback;
  }
}

function writePrivate(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, JSON.stringify(data, null, 2) + "\n", { mode: 0o600 });
  fs.chmodSync(file, 0o600);
}

export function normalizeUrl(url) {
  return String(url).replace(/\/+$/, "");
}

/** The Builduo to talk to: --url, $BUILDUO_URL, the linked project's, the last login's, or the default. */
export function builduoUrl(flags = {}, link = null) {
  const store = readJson(credentialsPath(), {});
  return normalizeUrl(flags.url || process.env.BUILDUO_URL || link?.url || store.current || DEFAULT_URL);
}

export function readCredentials(url) {
  const store = readJson(credentialsPath(), {});
  return store.accounts?.[normalizeUrl(url)] ?? null;
}

export function saveCredentials(url, creds) {
  const store = readJson(credentialsPath(), {});
  store.accounts = { ...(store.accounts ?? {}), [normalizeUrl(url)]: creds };
  store.current = normalizeUrl(url);
  writePrivate(credentialsPath(), store);
}

export function deleteCredentials(url) {
  const store = readJson(credentialsPath(), {});
  if (!store.accounts?.[normalizeUrl(url)]) return false;
  delete store.accounts[normalizeUrl(url)];
  writePrivate(credentialsPath(), store);
  return true;
}

// ── Project link ────────────────────────────────────────────────────

export function linkPath(dir) {
  return path.join(dir, ".builduo", "project.json");
}

export function readLink(dir) {
  return readJson(linkPath(dir), null);
}

export function writeLink(dir, link) {
  const file = linkPath(dir);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(link, null, 2) + "\n");
}
