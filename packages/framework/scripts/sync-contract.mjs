// Copies the gateway contract (src/gateway-contract.ts) into a package that ships its own copy.
// Usage, from that package: node ../framework/scripts/sync-contract.mjs   (its "sync" script)
// The copy lands in ./src/contract.ts; tests fail when a copy drifts from the original.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const original = path.join(path.dirname(fileURLToPath(import.meta.url)), "../src/gateway-contract.ts");
const header =
  "// GENERATED from packages/framework/src/gateway-contract.ts by 'pnpm run sync'. Do not edit:\n" +
  "// tests fail when this copy drifts.\n";
fs.writeFileSync(path.join(process.cwd(), "src/contract.ts"), header + fs.readFileSync(original, "utf8"));
console.log(`synced ${path.join(process.cwd(), "src/contract.ts")}`);
