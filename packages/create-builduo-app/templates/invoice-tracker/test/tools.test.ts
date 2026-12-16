/**
 * The tools, end to end: the app runs in-process on @builduo/node with an in-memory PGlite
 * database (Postgres, no server), and each call carries identity headers signed the way the
 * gateway signs them. Run with `npm test` (Node's test runner through tsx).
 */
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { pushSchema } from "drizzle-kit/api";
import type { PgDatabase } from "drizzle-orm/pg-core";
import { signGatewayHeaders } from "@builduo/framework";
import { createNodeApp, type NodeApp } from "@builduo/node";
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

/** The same call over HTTP, as the gateway forwards a frontend's request to /api. */
async function http(user: string, method: string, path: string, body?: unknown) {
  const headers = await signGatewayHeaders(
    { id: user, email: `${user}@example.com`, name: user, scopes: [], clientId: "web", tenant: "test" },
    { secret: SECRET, method, path: path.split("?")[0] },
  );
  const res = await app.fetch(
    new Request(`http://localhost${path}`, {
      method,
      headers: { ...headers, ...(body ? { "Content-Type": "application/json" } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
    }),
  );
  return { status: res.status, body: await res.json() };
}

test("the routes serve the same invoices as the tools, to the same person", async () => {
  const added = await http("cleo", "POST", "/api/invoices", { client: "Globex", amount: 75, dueDate: "2030-06-30" });
  assert.equal(added.status, 200);
  assert.deepEqual((await call("cleo", "list_invoices")).invoices.map((i: { id: string }) => i.id), [added.body.invoice.id]);

  const listed = await http("cleo", "GET", "/api/invoices?unpaidOnly=true");
  assert.deepEqual(listed.body.invoices.map((i: { client: string }) => i.client), ["Globex"]);

  const paid = await http("cleo", "POST", `/api/invoices/${added.body.invoice.id}/paid`);
  assert.equal(paid.body.invoice.paid, true);
  assert.equal((await http("dan", "GET", "/api/invoices")).body.invoices.length, 0);
  assert.equal((await http("cleo", "POST", "/api/invoices", { client: "" })).body.error, "VALIDATION_ERROR");
});

test("the home page is public HTML", async () => {
  const res = await app.fetch(new Request("http://localhost/"));
  assert.equal(res.status, 200);
  assert.match(res.headers.get("content-type") ?? "", /text\/html/);
  const html = await res.text();
  assert.match(html, /<h1>Invoice tracker<\/h1>/);
  assert.match(html, /http:\/\/localhost\/mcp/);
});
