#!/usr/bin/env bash
# Packed packages on a clean install (Phase 3 test seam): pack @buildee/framework, @buildee/cli,
# @buildee/gateway-auth and create-buildee-app as they'd be published, create a project outside
# the monorepo from the packed create-buildee-app, install it from the tarballs plus the public
# registry, type-check it, and call tools/list through `buildee dev`.
# Needs network access to the npm registry. Usage: scripts/check-packed-install.sh [workdir]
set -euo pipefail

V2="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
WORK="${1:-$(mktemp -d -t buildee-packed-XXXX)}"
PACKS="$WORK/packs"
TSC_BIN="$V2/packages/framework/node_modules/.bin"
mkdir -p "$PACKS"

echo "==> Packing into $PACKS"
for p in framework gateway-auth cli create-buildee-app; do
  (cd "$V2/packages/$p" && PATH="$TSC_BIN:$PATH" pnpm pack --pack-destination "$PACKS" >/dev/null)
done
rm -rf "$V2/packages/framework/dist" "$V2/packages/gateway-auth/dist"
ls "$PACKS"

echo "==> Creating a project from the packed create-buildee-app"
mkdir -p "$WORK/creator"
tar xzf "$PACKS"/create-buildee-app-*.tgz -C "$WORK/creator"
(cd "$WORK" && node creator/package/bin/create-buildee-app.mjs my-tools --no-install >/dev/null)
APP="$WORK/my-tools"

echo "==> Installing from the tarballs (framework, cli) and the registry"
node -e '
const fs = require("fs"); const path = require("path");
const [app, packs] = process.argv.slice(1);
const pkg = JSON.parse(fs.readFileSync(path.join(app, "package.json"), "utf8"));
const tgz = (prefix) => "file:" + path.join(packs, fs.readdirSync(packs).find((f) => f.startsWith(prefix)));
if (!/^\^0\./.test(pkg.dependencies["@buildee/framework"])) throw new Error("template should use a semver range");
pkg.dependencies["@buildee/framework"] = tgz("buildee-framework-");
pkg.devDependencies["@buildee/cli"] = tgz("buildee-cli-");
// The CLI depends on @buildee/gateway-auth, also not on the registry yet
pkg.overrides = { "@buildee/gateway-auth": tgz("buildee-gateway-auth-") };
fs.writeFileSync(path.join(app, "package.json"), JSON.stringify(pkg, null, 2));
' "$APP" "$PACKS"
(cd "$APP" && npm install --no-audit --no-fund --loglevel=error)

echo "==> Type-checking"
(cd "$APP" && npx tsc --noEmit)
test ! -e "$APP/node_modules/@buildee/framework/src" || { echo "framework shipped its TS source"; exit 1; }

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
