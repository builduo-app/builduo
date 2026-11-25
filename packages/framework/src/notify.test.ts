import { describe, it, expect, vi } from "vitest";
import {
  APP_SIGNATURE_HEADER,
  APP_WORKER_HEADER,
  appRequestSignedString,
  createNotifier,
  NotifyError,
  builduoOrigin,
  NOTIFY_PATH,
} from "./notify.js";
import { hmacSha256Hex } from "./gateway-contract.js";

/** Builduo's check, recomputed: the HMAC over the signed string with the app's secret. */
async function signedBy(signature: string, req: { worker: string; method: string; path: string; body: string }, secret: string) {
  const m = /^t=(\d{1,12}),v1=([0-9a-f]{64})$/.exec(signature);
  if (!m) return false;
  return m[2] === (await hmacSha256Hex(secret, appRequestSignedString(Number(m[1]), req.worker, req.method, req.path, req.body)));
}
import { createServiceContext } from "./context.js";

const SECRET = "n".repeat(64);
const ENV = {
  WORKER_NAME: "abc123-production",
  BUILDUO_GATEWAY_SECRET: SECRET,
  JWKS_URL: "https://app.builduo.com/.well-known/jwks.json",
};

function fakeFetch(status = 200, body: unknown = { id: "n-1", status: "sent" }) {
  return vi.fn(async (_url: string, _init: RequestInit) =>
    new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } }),
  );
}

describe("ctx.notify", () => {
  it("posts a signed request to Builduo that Builduo's check accepts", async () => {
    const fetchImpl = fakeFetch();
    const notify = createNotifier(ENV, fetchImpl as unknown as typeof fetch);
    const result = await notify({ id: "ps_abc" }, { subject: "Overdue", text: "2 invoices are overdue" });
    expect(result).toEqual({ id: "n-1", status: "sent" });

    const [url, init] = fetchImpl.mock.calls[0];
    expect(url).toBe(`https://app.builduo.com${NOTIFY_PATH}`);
    const headers = init.headers as Record<string, string>;
    expect(headers[APP_WORKER_HEADER]).toBe("abc123-production");
    const body = String(init.body);
    expect(JSON.parse(body)).toMatchObject({ to: "ps_abc", subject: "Overdue", text: "2 invoices are overdue" });
    expect(JSON.parse(body).requestId).toMatch(/^[0-9a-f-]{36}$/);
    const req = { worker: "abc123-production", method: "POST", path: NOTIFY_PATH, body };
    expect(await signedBy(headers[APP_SIGNATURE_HEADER], req, SECRET)).toBe(true);
    // Another app's secret or a changed body do not verify (Builduo's own spec covers the time window)
    expect(await signedBy(headers[APP_SIGNATURE_HEADER], req, "x".repeat(64))).toBe(false);
    expect(await signedBy(headers[APP_SIGNATURE_HEADER], { ...req, body: body + " " }, SECRET)).toBe(false);
  });

  it("accepts a plain string and a user id; prefers BUILDUO_URL", async () => {
    const fetchImpl = fakeFetch();
    await createNotifier({ ...ENV, BUILDUO_URL: "https://staging.example/" }, fetchImpl as unknown as typeof fetch)(
      "ps_xyz",
      "hello",
    );
    expect(fetchImpl.mock.calls[0][0]).toBe(`https://staging.example${NOTIFY_PATH}`);
    expect(JSON.parse(String(fetchImpl.mock.calls[0][1].body))).toMatchObject({ to: "ps_xyz", text: "hello" });
    expect(builduoOrigin({})).toBeNull();
  });

  it("surfaces Builduo's refusal (rate limit) as a NotifyError", async () => {
    const notify = createNotifier(
      ENV,
      fakeFetch(429, { code: "RATE_LIMITED", message: "Too many notifications" }) as unknown as typeof fetch,
    );
    const err = await notify("ps_abc", "x").catch((e) => e);
    expect(err).toBeInstanceOf(NotifyError);
    expect(err.status).toBe(429);
    expect(err.code).toBe("RATE_LIMITED");
    expect(err.message).toBe("Too many notifications");
  });

  it("posts to a team channel by name, and reports how it was delivered (6.4)", async () => {
    const fetchImpl = fakeFetch(200, { id: "n-2", status: "sent", via: "slack" });
    const result = await createNotifier(ENV, fetchImpl as unknown as typeof fetch)({ channel: "ops" }, "Nightly report ready");
    expect(result).toEqual({ id: "n-2", status: "sent", via: "slack" });
    const body = JSON.parse(String(fetchImpl.mock.calls[0][1].body));
    expect(body).toMatchObject({ channel: "ops", text: "Nightly report ready" });
    expect(body.to).toBeUndefined();
  });

  it("refuses without a recipient or configuration", async () => {
    const fetchImpl = fakeFetch();
    await expect(createNotifier(ENV, fetchImpl as unknown as typeof fetch)(undefined as never, "x")).rejects.toThrow(
      /needs a user/,
    );
    await expect(createNotifier({}, fetchImpl as unknown as typeof fetch)("ps_a", "x")).rejects.toMatchObject({
      code: "NOT_CONFIGURED",
    });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("is on every service context", () => {
    const ctx = createServiceContext(ENV as unknown as CloudflareBindings, {
      waitUntil: vi.fn(),
      passThroughOnException: vi.fn(),
    } as unknown as ExecutionContext);
    expect(typeof ctx.notify).toBe("function");
  });
});
