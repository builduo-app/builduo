// Copies packages/framework/src/gateway-contract.ts to src/contract.ts (run: pnpm run sync).
// The framework's test fails when the copy drifts.
import fs from "node:fs";
const header =
  "// GENERATED from packages/framework/src/gateway-contract.ts by 'pnpm run sync'. Do not edit:\n" +
  "// the framework's test fails when this copy drifts.\n";
fs.writeFileSync("src/contract.ts", header + fs.readFileSync("../framework/src/gateway-contract.ts", "utf8"));
