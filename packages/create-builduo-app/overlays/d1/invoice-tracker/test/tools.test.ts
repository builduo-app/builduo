/**
 * The tools, end to end: the worker runs in-process with a local D1 database from wrangler (no
 * Cloudflare account, nothing kept on disk), the migrations in drizzle/ applied, and each call
 * carries identity headers signed the way the gateway signs them. Run with `npm test`.
 */
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { getPlatformProxy } from "wrangler";
import { signGatewayHeaders } from "@builduo/framework";
import worker from "../src/index.js";

const SECRET = "test-secret-".padEnd(64, "x");
let proxy: Awaited<ReturnType<typeof getPlatformProxy<{ DB: D1Database }>>>;
let env: Record<string, unknown>;

before(async () => {
  proxy = await getPlatformProxy<{ DB: D1Database }>({ persist: false });
  env = { ...proxy.env, BUILDUO_GATEWAY_SECRET: SECRET };
  // The migrations, as `builduo dev` and `builduo self-host` apply them
  for (const file of fs.readdirSync("drizzle").filter((f) => f.endsWith(".sql")).sort()) {
    for (const statement of fs.readFileSync(`drizzle/${file}`, "utf8").split("--> statement-breakpoint")) {
      if (statement.trim()) await proxy.env.DB.prepare(statement).run();
    }
  }
});

after(() => proxy?.dispose());

async function send(request: Request): Promise<Response> {
  const app = worker as unknown as { fetch(r: Request, e: unknown, c: unknown): Promise<Response> };
  return app.fetch(request, env, proxy.ctx);
}

let id = 0;
async function call(user: string, name: string, args: Record<string, unknown> = {}) {
  const headers = await signGatewayHeaders(
    { id: user, email: `${user}@example.com`, name: user, scopes: [], clientId: "test", tenant: "test" },
    { secret: SECRET, method: "POST", path: "/mcp" },
  );
  const res = await send(
    new Request("http://localhost/mcp", {
      method: "POST",
      headers: { ...headers, "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method: "tools/call", params: { name, arguments: args } }),
    }),
  );
  const text = await res.text();
  const reply = JSON.parse(text.startsWith("event:") ? text.split("\n").find((l) => l.startsWith("data:"))!.slice(5) : text);
  if (reply.result?.isError) throw new Error(reply.result.content[0].text);
  return JSON.parse(reply.result.content[0].text);
}

test("invoice tools add, list and mark invoices paid, per person", async () => {
  const { invoice } = await call("ana", "add_invoice", { client: "Acme", amount: 120, dueDate: "2020-01-31" });
  assert.equal(invoice.client, "Acme");
  assert.equal(invoice.amount, 120);
  assert.equal(invoice.currency, "USD");
  assert.equal(invoice.paid, false);

  assert.deepEqual((await call("ana", "list_overdue")).overdue.map((i: { client: string }) => i.client), ["Acme"]);
  assert.equal((await call("ana", "mark_paid", { id: invoice.id })).invoice.paid, true);
  assert.deepEqual((await call("ana", "list_invoices", { unpaidOnly: true })).invoices, []);

  // Someone else sees nothing of it
  assert.deepEqual((await call("ben", "list_invoices")).invoices, []);
});
