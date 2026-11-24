/**
 * The tools, end to end: the app runs in-process on @buildee/node with an in-memory PGlite
 * database (Postgres, no server), and each call carries identity headers signed the way the
 * gateway signs them. Run with `npm test` (Node's test runner through tsx).
 */
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { pushSchema } from "drizzle-kit/api";
import type { PgDatabase } from "drizzle-orm/pg-core";
import { signGatewayHeaders } from "@buildee/framework";
import { createNodeApp, type NodeApp } from "@buildee/node";
import worker from "../src/index.js";
import * as schema from "../src/db/schema.js";

const SECRET = "test-secret-".padEnd(64, "x");
let app: NodeApp;

before(async () => {
  app = await createNodeApp(worker, { database: "pglite:memory", env: { BUILDUO_GATEWAY_SECRET: SECRET } });
  await (await pushSchema(schema, app.database!.db as unknown as PgDatabase<any>)).apply();
});

after(() => app?.close());

let id = 0;
async function call(user: string, name: string, args: Record<string, unknown> = {}) {
  const headers = await signGatewayHeaders(
    { id: user, email: `${user}@example.com`, name: user, scopes: [], clientId: "test", tenant: "test" },
    { secret: SECRET, method: "POST", path: "/mcp" },
  );
  const res = await app.fetch(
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
