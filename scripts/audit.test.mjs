// The audit gates fail closed, however the script is started (node --test scripts/oss/audit.test.mjs).
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "audit test ")));
// Started through a symlinked folder whose path has spaces (like /var vs /private/var on macOS)
const linked = path.join(tmp, "linked scripts");
fs.symlinkSync(here, linked, "dir");
const script = path.join(linked, "audit.mjs");

function repo(name, files) {
  const dir = path.join(tmp, name);
  fs.mkdirSync(dir, { recursive: true });
  const git = (...args) => execFileSync("git", ["-C", dir, ...args], { stdio: "pipe" });
  git("init", "-q");
  for (const [file, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    fs.writeFileSync(path.join(dir, file), content);
  }
  git("add", "-A");
  git("-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-q", "-m", "test");
  return dir;
}

const run = (args, env = {}) => spawnSync(process.execPath, [script, ...args], { encoding: "utf8", env: { ...process.env, ...env } });

test("env: runs from a symlinked path with spaces and fails on a real-looking value", () => {
  const bad = repo("bad env", { ".env.example": "API_KEY=Zq81kLmT0pXy2RvW94hJ\n" });
  const r = run(["env", bad]);
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stdout, /FAILED/);

  const good = repo("good env", { ".env.example": "API_KEY=your-key-here\nDATABASE_URL=\nPORT=8788\n" });
  const ok = run(["env", good]);
  assert.equal(ok.status, 0, ok.stdout + ok.stderr);
  assert.equal(ok.stdout.trim().split("\n").at(-1), "OK");
});

test("private: fails without patterns, on text history and inside binary files", () => {
  const clean = repo("clean", { "README.md": "hello\n" });
  const none = run(["private", clean], { OSS_PRIVATE_PATTERNS: "", OSS_PRIVATE_PATTERNS_FILE: "" });
  assert.equal(none.status, 1);
  assert.match(none.stderr, /no private patterns/);

  const patterns = { OSS_PRIVATE_PATTERNS: "secret-infra-name", OSS_PRIVATE_PATTERNS_FILE: "" };
  assert.equal(run(["private", clean], patterns).status, 0);

  const text = repo("text", { "a.ts": "const queue = 'secret-infra-name';\n" });
  assert.equal(run(["private", text], patterns).status, 1);

  const inImage = repo("image", { "logo.png": Buffer.concat([Buffer.from([0x89, 0x50, 0, 0]), Buffer.from("secret-infra-name")]) });
  const r = run(["private", inImage], patterns);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /binary content/);

  const blob = repo("blob", { "data.bin": Buffer.from([1, 2, 0, 3]) });
  const b = run(["private", blob], patterns);
  assert.equal(b.status, 1);
  assert.match(b.stderr, /binary file outside the allowlist/);
});

test("a check name it doesn't know is a usage error, not a pass", () => {
  const r = run(["licences"]);
  assert.equal(r.status, 2);
});

test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
