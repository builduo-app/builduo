import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { signGatewayHeaders } from "./gateway-contract.js";
import { verifyBuilduoRequest, withBuilduoIdentity } from "../../gateway-auth/src/index.js";

/**
 * @buildee/gateway-auth (3.5) is the framework's gateway contract for servers without the
 * framework. Its copy of the contract must not drift, and it must accept what the gateway signs.
 */
const SECRET = "b".repeat(64);
const identity = {
  id: "ps_byo0000000000000000000000000000",
  email: "dev@client.example",
  name: "Dev",
  scopes: ["mcp:tools"],
  clientId: "c1",
  tenant: "t1",
};

describe("@buildee/gateway-auth", () => {
  it("ships the same contract as the framework (run `pnpm run sync` in packages/gateway-auth)", () => {
    const here = path.dirname(new URL(import.meta.url).pathname);
    const original = fs.readFileSync(path.join(here, "gateway-contract.ts"), "utf8");
    const copy = fs.readFileSync(path.join(here, "../../gateway-auth/src/contract.ts"), "utf8");
    expect(copy.split("\n").slice(2).join("\n")).toBe(original);
  });

  it("verifies headers signed by the gateway and refuses forged ones", async () => {
    const headers = await signGatewayHeaders(identity, { secret: SECRET, method: "POST", path: "/api/mcp" });
    const req = (h: Record<string, string>) => new Request("https://x-k3f9.builduo.app/api/mcp", { method: "POST", headers: h });
    const user = await verifyBuilduoRequest(req(headers), { BUILDUO_GATEWAY_SECRET: SECRET });
    expect(user).toEqual(identity);

    await expect(
      verifyBuilduoRequest(req({ ...headers, "x-builduo-user-id": "ps_someoneelse" }), { BUILDUO_GATEWAY_SECRET: SECRET }),
    ).rejects.toThrow(/does not verify/);
  });

  it("wraps a fetch handler with a 401 for requests that skipped the gateway", async () => {
    const handler = withBuilduoIdentity(async (_req, _env, user) => Response.json({ who: user.id }));
    const env = { BUILDUO_GATEWAY_SECRET: SECRET };
    const direct = await handler(new Request("https://x/mcp", { method: "POST" }), env);
    expect(direct.status).toBe(401);
    const headers = await signGatewayHeaders(identity, { secret: SECRET, method: "POST", path: "/mcp" });
    const ok = await handler(new Request("https://x/mcp", { method: "POST", headers }), env);
    expect(await ok.json()).toEqual({ who: identity.id });
  });
});
