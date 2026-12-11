#!/usr/bin/env bash
# Packed packages on a clean install (Phase 3 and 4 test seam): pack every public package as it
# would be published, create a project in an empty directory from the packed create-builduo-app
# (no monorepo, no Builduo credentials), install it from the tarballs plus the public registry,
# check the optional heavy modules stay out, type-check it, and call tools/list through
# `builduo dev`; then load the packed @builduo/gateway and @builduo/node.
# Needs network access to the npm registry. Usage: scripts/check-packed-install.sh [workdir]
set -euo pipefail

V2="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
WORK="${1:-$(mktemp -d -t builduo-packed-XXXX)}"
PACKS="$WORK/packs"
TSC_BIN="$V2/packages/framework/node_modules/.bin"
mkdir -p "$PACKS"

echo "==> Packing into $PACKS"
for p in framework gateway-auth gateway node issuer cli create-builduo-app; do
  (cd "$V2/packages/$p" && PATH="$TSC_BIN:$PATH" pnpm pack --pack-destination "$PACKS" >/dev/null)
done
rm -rf "$V2/packages/framework/dist" "$V2/packages/gateway-auth/dist" "$V2/packages/gateway/dist" "$V2/packages/node/dist" "$V2/packages/issuer/dist"
ls "$PACKS"

echo "==> Creating a project from the packed create-builduo-app"
mkdir -p "$WORK/creator"
tar xzf "$PACKS"/create-builduo-app-*.tgz -C "$WORK/creator"
(cd "$WORK" && node creator/package/bin/create-builduo-app.mjs my-tools --no-install >/dev/null)
APP="$WORK/my-tools"

echo "==> Installing from the tarballs (framework, cli, node) and the registry"
node -e '
const fs = require("fs"); const path = require("path");
const [app, packs] = process.argv.slice(1);
const pkg = JSON.parse(fs.readFileSync(path.join(app, "package.json"), "utf8"));
const tgz = (prefix) => "file:" + path.join(packs, fs.readdirSync(packs).find((f) => f.startsWith(prefix)));
if (!/^\^0\./.test(pkg.dependencies["@builduo/framework"])) throw new Error("template should use a semver range");
pkg.dependencies["@builduo/framework"] = tgz("builduo-framework-");
pkg.devDependencies["@builduo/cli"] = tgz("builduo-cli-");
pkg.devDependencies["@builduo/node"] = tgz("builduo-node-");
// The CLI depends on @builduo/gateway-auth, also not on the registry yet
pkg.overrides = { "@builduo/gateway-auth": tgz("builduo-gateway-auth-") };
fs.writeFileSync(path.join(app, "package.json"), JSON.stringify(pkg, null, 2));
' "$APP" "$PACKS"
(cd "$APP" && npm install --no-audit --no-fund --loglevel=error)

echo "==> Optional modules stay out of a fresh install (D19, plan 4.3)"
for heavy in @browserbasehq/stagehand playwright @cloudflare/playwright googleapis grammy better-auth; do
  test ! -e "$APP/node_modules/$heavy" || { echo "$heavy is installed by default; it belongs in a module"; exit 1; }
done

echo "==> Type-checking"
(cd "$APP" && npx tsc --noEmit)
test ! -e "$APP/node_modules/@builduo/framework/src" || { echo "framework shipped its TS source"; exit 1; }

echo "==> The project's own tests"
(cd "$APP" && npm test)

echo "==> builduo dev → tools/list"
PORT=$(node -e 'const s=require("net").createServer().listen(0,()=>{console.log(s.address().port);s.close()})')
(cd "$APP" && npx builduo dev --port "$PORT" > "$WORK/dev.log" 2>&1 &)
for _ in $(seq 1 90); do grep -q "is running" "$WORK/dev.log" && break; sleep 1; done
grep -q "is running" "$WORK/dev.log" || { cat "$WORK/dev.log"; exit 1; }
OUT=$(curl -s -X POST "http://127.0.0.1:$PORT/mcp" -H 'Content-Type: application/json' \
  -H 'Accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}')
pkill -f "builduo dev --port $PORT" || true
for t in add_invoice list_invoices list_overdue mark_paid; do
  echo "$OUT" | grep -q "\"$t\"" || { echo "tools/list is missing $t: $OUT"; exit 1; }
done
echo "OK: packed install type-checks and serves add_invoice, list_invoices, list_overdue, mark_paid ($WORK)"

echo "==> The packed @builduo/gateway, @builduo/node and @builduo/issuer load from their published entry points"
mkdir -p "$WORK/selfhost"
(cd "$WORK/selfhost" && npm init -y >/dev/null && npm install --no-audit --no-fund --loglevel=error \
  "$(ls "$PACKS"/builduo-gateway-[0-9]*.tgz)" "$(ls "$PACKS"/builduo-node-*.tgz)" "$(ls "$PACKS"/builduo-framework-*.tgz)" "$(ls "$PACKS"/builduo-issuer-*.tgz)" \
  && node --input-type=module -e '
import { gatewayWorker, createGateway } from "@builduo/gateway";
import { createNodeApp, createDiskStorage } from "@builduo/node";
import { createIssuer, generateSigningKey } from "@builduo/issuer";
import { createIssuerWorker } from "@builduo/issuer/worker";
if (typeof gatewayWorker.fetch !== "function" || typeof createGateway !== "function") throw new Error("gateway exports");
if (typeof createNodeApp !== "function" || typeof createDiskStorage !== "function") throw new Error("node exports");
if (typeof createIssuer !== "function" || typeof generateSigningKey !== "function" || typeof createIssuerWorker !== "function") throw new Error("issuer exports");
const res = await gatewayWorker.fetch(new Request("https://x.test/mcp"), {});
if (res.status !== 500) throw new Error("an unconfigured gateway should say so");
console.log("gateway, node and issuer load");
')
echo "OK: packed @builduo/gateway, @builduo/node and @builduo/issuer load"
