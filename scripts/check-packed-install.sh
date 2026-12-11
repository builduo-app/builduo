#!/usr/bin/env bash
# Packed packages on a clean install (Phase 3 and 4 test seam): pack every public package as it
# would be published, create a project in an empty directory from the packed create-buildee-app
# (no monorepo, no Builduo credentials), install it from the tarballs plus the public registry,
# check the optional heavy modules stay out, type-check it, and call tools/list through
# `buildee dev`; then load the packed @buildee/gateway and @buildee/node.
# Needs network access to the npm registry. Usage: scripts/check-packed-install.sh [workdir]
set -euo pipefail

V2="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
WORK="${1:-$(mktemp -d -t buildee-packed-XXXX)}"
PACKS="$WORK/packs"
TSC_BIN="$V2/packages/framework/node_modules/.bin"
mkdir -p "$PACKS"

echo "==> Packing into $PACKS"
for p in framework gateway-auth gateway node issuer cli create-buildee-app; do
  (cd "$V2/packages/$p" && PATH="$TSC_BIN:$PATH" pnpm pack --pack-destination "$PACKS" >/dev/null)
done
rm -rf "$V2/packages/framework/dist" "$V2/packages/gateway-auth/dist" "$V2/packages/gateway/dist" "$V2/packages/node/dist" "$V2/packages/issuer/dist"
ls "$PACKS"

echo "==> Creating a project from the packed create-buildee-app"
mkdir -p "$WORK/creator"
tar xzf "$PACKS"/create-buildee-app-*.tgz -C "$WORK/creator"
(cd "$WORK" && node creator/package/bin/create-buildee-app.mjs my-tools --no-install >/dev/null)
APP="$WORK/my-tools"

echo "==> Installing from the tarballs (framework, cli, node) and the registry"
node -e '
const fs = require("fs"); const path = require("path");
const [app, packs] = process.argv.slice(1);
const pkg = JSON.parse(fs.readFileSync(path.join(app, "package.json"), "utf8"));
const tgz = (prefix) => "file:" + path.join(packs, fs.readdirSync(packs).find((f) => f.startsWith(prefix)));
if (!/^\^0\./.test(pkg.dependencies["@buildee/framework"])) throw new Error("template should use a semver range");
pkg.dependencies["@buildee/framework"] = tgz("buildee-framework-");
pkg.devDependencies["@buildee/cli"] = tgz("buildee-cli-");
pkg.devDependencies["@buildee/node"] = tgz("buildee-node-");
// The CLI depends on @buildee/gateway-auth, also not on the registry yet
pkg.overrides = { "@buildee/gateway-auth": tgz("buildee-gateway-auth-") };
fs.writeFileSync(path.join(app, "package.json"), JSON.stringify(pkg, null, 2));
' "$APP" "$PACKS"
(cd "$APP" && npm install --no-audit --no-fund --loglevel=error)

echo "==> Optional modules stay out of a fresh install (D19, plan 4.3)"
for heavy in @browserbasehq/stagehand playwright @cloudflare/playwright googleapis grammy better-auth; do
  test ! -e "$APP/node_modules/$heavy" || { echo "$heavy is installed by default; it belongs in a module"; exit 1; }
done

echo "==> Type-checking"
(cd "$APP" && npx tsc --noEmit)
test ! -e "$APP/node_modules/@buildee/framework/src" || { echo "framework shipped its TS source"; exit 1; }

echo "==> The project's own tests"
(cd "$APP" && npm test)

echo "==> buildee dev → tools/list"
PORT=$(node -e 'const s=require("net").createServer().listen(0,()=>{console.log(s.address().port);s.close()})')
(cd "$APP" && npx buildee dev --port "$PORT" > "$WORK/dev.log" 2>&1 &)
for _ in $(seq 1 90); do grep -q "is running" "$WORK/dev.log" && break; sleep 1; done
grep -q "is running" "$WORK/dev.log" || { cat "$WORK/dev.log"; exit 1; }
OUT=$(curl -s -X POST "http://127.0.0.1:$PORT/mcp" -H 'Content-Type: application/json' \
  -H 'Accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}')
pkill -f "buildee dev --port $PORT" || true
for t in add_invoice list_invoices list_overdue mark_paid; do
  echo "$OUT" | grep -q "\"$t\"" || { echo "tools/list is missing $t: $OUT"; exit 1; }
done
echo "OK: packed install type-checks and serves add_invoice, list_invoices, list_overdue, mark_paid ($WORK)"

echo "==> The packed @buildee/gateway, @buildee/node and @buildee/issuer load from their published entry points"
mkdir -p "$WORK/selfhost"
(cd "$WORK/selfhost" && npm init -y >/dev/null && npm install --no-audit --no-fund --loglevel=error \
  "$(ls "$PACKS"/buildee-gateway-0*.tgz)" "$(ls "$PACKS"/buildee-node-*.tgz)" "$(ls "$PACKS"/buildee-framework-*.tgz)" "$(ls "$PACKS"/buildee-issuer-*.tgz)" \
  && node --input-type=module -e '
import { gatewayWorker, createGateway } from "@buildee/gateway";
import { createNodeApp, createDiskStorage } from "@buildee/node";
import { createIssuer, generateSigningKey } from "@buildee/issuer";
import { createIssuerWorker } from "@buildee/issuer/worker";
if (typeof gatewayWorker.fetch !== "function" || typeof createGateway !== "function") throw new Error("gateway exports");
if (typeof createNodeApp !== "function" || typeof createDiskStorage !== "function") throw new Error("node exports");
if (typeof createIssuer !== "function" || typeof generateSigningKey !== "function" || typeof createIssuerWorker !== "function") throw new Error("issuer exports");
const res = await gatewayWorker.fetch(new Request("https://x.test/mcp"), {});
if (res.status !== 500) throw new Error("an unconfigured gateway should say so");
console.log("gateway, node and issuer load");
')
echo "OK: packed @buildee/gateway, @buildee/node and @buildee/issuer load"
