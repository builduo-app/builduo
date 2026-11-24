// Stands in for `wrangler deploy --dry-run --outdir <dir>`: writes a one-module bundle.
import fs from "node:fs";
import path from "node:path";
const args = process.argv.slice(2);
const outdir = args[args.indexOf("--outdir") + 1];
if (process.env.FAKE_WRANGLER_FAIL) {
  console.error("✘ [ERROR] Could not resolve \"./missing.js\"");
  process.exit(1);
}
fs.mkdirSync(outdir, { recursive: true });
fs.writeFileSync(path.join(outdir, "index.js"), "export default { fetch() { return new Response('ok') } }");
fs.writeFileSync(path.join(outdir, "index.js.map"), "{}");
