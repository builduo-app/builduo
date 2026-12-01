/**
 * Running wrangler for self-hosting: the project's own wrangler, or npx. BUILDEE_WRANGLER points
 * tests at a fake. Every call is synchronous and its output captured; failures become CliErrors
 * that show wrangler's own message.
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { CliError } from "./errors.mjs";

export function wranglerCommand(dir) {
  if (process.env.BUILDEE_WRANGLER) return { cmd: process.execPath, args: [process.env.BUILDEE_WRANGLER] };
  const local = path.join(dir, "node_modules", ".bin", process.platform === "win32" ? "wrangler.cmd" : "wrangler");
  if (fs.existsSync(local)) return { cmd: local, args: [] };
  return { cmd: process.platform === "win32" ? "npx.cmd" : "npx", args: ["--yes", "wrangler"] };
}

/** Run `wrangler <args>` in `dir`; `input` goes to stdin (secret values). Returns stdout. */
export function wrangler(dir, args, { input, config, allowFailure = false } = {}) {
  const { cmd, args: base } = wranglerCommand(dir);
  const full = [...base, ...args, ...(config ? ["-c", config] : [])];
  const r = spawnSync(cmd, full, { cwd: dir, encoding: "utf8", input: input ?? "", env: { ...process.env, CI: process.env.CI ?? "" } });
  if (r.status !== 0 && !allowFailure) {
    const shown = ["wrangler", ...args, ...(config ? ["-c", config] : [])].join(" ");
    throw new CliError(`\`${shown}\` failed:\n${(r.stderr || r.stdout || "").trim().slice(-2000)}`);
  }
  return { ok: r.status === 0, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
}

/** The workers.dev (or custom) URL wrangler deploy printed. */
export function deployedUrl(stdout) {
  const m = /(https?:\/\/[^\s"']+\.workers\.dev)\b/.exec(stdout) ?? /(https?:\/\/[^\s"']+)/.exec(stdout);
  return m ? m[1].replace(/\/+$/, "") : null;
}

/** Secret names set on the worker of `config` (or the project's own). */
export function secretNames(dir, config) {
  const r = wrangler(dir, ["secret", "list", "--format", "json"], { config, allowFailure: true });
  if (!r.ok) return new Set();
  try {
    return new Set(JSON.parse(r.stdout).map((s) => s.name));
  } catch {
    return new Set();
  }
}
