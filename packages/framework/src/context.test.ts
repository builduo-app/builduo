import { describe, it, expect, vi } from "vitest";
import { createServiceContext } from "./context.js";
import { signJob } from "./gateway-contract.js";

const TEST_SECRET = "s".repeat(32);

function makeEnv(extras: Record<string, unknown> = {}): CloudflareBindings {
  return {
    R2_BUCKET: { put: vi.fn() } as unknown as R2Bucket,
    AI: { run: vi.fn() } as unknown as Ai,
    WORKER_NAME: "test-worker",
    BUILDUO_GATEWAY_SECRET: TEST_SECRET,
    ...extras,
  } as unknown as CloudflareBindings;
}

function makeExecCtx(): ExecutionContext {
  return {
    waitUntil: vi.fn(),
    passThroughOnException: vi.fn(),
  } as unknown as ExecutionContext;
}

describe("createServiceContext", () => {
  it("populates r2 from env.R2_BUCKET", () => {
    const env = makeEnv();
    const ctx = createServiceContext(env, makeExecCtx());
    expect(ctx.r2).toBe(env.R2_BUCKET);
  });

  it("ctx.ai wraps env.AI: generate/embed, and run for older code", async () => {
    const env = makeEnv();
    const run = env.AI.run as unknown as ReturnType<typeof vi.fn>;
    const ctx = createServiceContext(env, makeExecCtx());

    run.mockResolvedValueOnce({ response: "hi there" });
    expect(await ctx.ai.generate({ prompt: "hi", system: "be brief" })).toEqual({ text: "hi there" });
    expect(run).toHaveBeenLastCalledWith("@cf/meta/llama-3.1-8b-instruct", {
      messages: [
        { role: "system", content: "be brief" },
        { role: "user", content: "hi" },
      ],
    });

    run.mockResolvedValueOnce({ data: [[1, 2]] });
    expect(await ctx.ai.embed(["a"])).toEqual([[1, 2]]);

    run.mockResolvedValueOnce("raw");
    expect(await ctx.ai.run("@cf/x" as never, {} as never)).toBe("raw");
  });

  it("ctx.storage wraps the bucket with S3-style calls", async () => {
    const stored = new Map<string, string>();
    const object = (key: string) => ({ key, size: stored.get(key)!.length, httpMetadata: { contentType: "text/plain" }, customMetadata: {}, uploaded: new Date(0) });
    const bucket = {
      put: async (key: string, body: string) => (stored.set(key, body), object(key)),
      get: async (key: string) =>
        stored.has(key) ? { ...object(key), body: null, text: async () => stored.get(key), arrayBuffer: async () => new ArrayBuffer(0) } : null,
      list: async ({ prefix }: { prefix?: string }) => ({
        objects: [...stored.keys()].filter((k) => k.startsWith(prefix ?? "")).map(object),
        truncated: false,
      }),
      delete: async (key: string) => void stored.delete(key),
    };
    const ctx = createServiceContext(makeEnv({ R2_BUCKET: bucket }), makeExecCtx());
    await ctx.storage.put("notes/a.txt", "hello", { contentType: "text/plain" });
    expect(await (await ctx.storage.get("notes/a.txt"))!.text()).toBe("hello");
    expect((await ctx.storage.list({ prefix: "notes/" })).objects.map((o) => o.key)).toEqual(["notes/a.txt"]);
    await ctx.storage.delete("notes/a.txt");
    expect(await ctx.storage.get("notes/a.txt")).toBeNull();
  });

  it("populates env with the full bindings object", () => {
    const env = makeEnv();
    const ctx = createServiceContext(env, makeExecCtx());
    expect(ctx.env).toBe(env);
  });

  it("delegates waitUntil to the ExecutionContext", () => {
    const execCtx = makeExecCtx();
    const ctx = createServiceContext(makeEnv(), execCtx);
    const p = Promise.resolve();
    ctx.waitUntil(p);
    expect(execCtx.waitUntil).toHaveBeenCalledWith(p);
  });

  it("throws a helpful error when a tool reads ctx.db without a database", () => {
    const ctx = createServiceContext(makeEnv(), makeExecCtx());
    expect(() => ctx.db).toThrow(/uses ctx\.db, but the app has no database/);
  });

  it("accepts a db override", () => {
    const fakeDb = { query: vi.fn() };
    const ctx = createServiceContext(makeEnv(), makeExecCtx(), { db: fakeDb });
    expect(ctx.db).toBe(fakeDb);
  });

  it("sets user to undefined by default", () => {
    const ctx = createServiceContext(makeEnv(), makeExecCtx());
    expect(ctx.user).toBeUndefined();
  });

  it("accepts a user override", () => {
    const user = { id: "u1", email: "a@b.com" };
    const ctx = createServiceContext(makeEnv(), makeExecCtx(), { user });
    expect(ctx.user).toBe(user);
  });

  it("provides an enqueue function", () => {
    const ctx = createServiceContext(makeEnv(), makeExecCtx());
    expect(typeof ctx.enqueue).toBe("function");
  });

  describe("enqueue", () => {
    it("sends envelope with scriptName, handler, and payload to the named queue binding", async () => {
      const sendFn = vi.fn().mockResolvedValue(undefined);
      const env = makeEnv({ "email-queue": { send: sendFn } });
      const ctx = createServiceContext(env, makeExecCtx());

      await ctx.enqueue("email-queue", { to: "a@b.com" });

      expect(sendFn).toHaveBeenCalledOnce();
      expect(sendFn).toHaveBeenCalledWith({
        scriptName: "test-worker",
        handler: "email-queue",
        payload: { to: "a@b.com" },
        signature: await signJob(TEST_SECRET, "test-worker", "email-queue", { to: "a@b.com" }),
      });
    });

    it("refuses to enqueue in WfP mode when the app has no gateway secret", async () => {
      const sendFn = vi.fn().mockResolvedValue(undefined);
      const env = makeEnv({ "email-queue": { send: sendFn }, BUILDUO_GATEWAY_SECRET: undefined });
      const ctx = createServiceContext(env, makeExecCtx());

      await expect(ctx.enqueue("email-queue", {})).rejects.toThrow("gateway secret");
      expect(sendFn).not.toHaveBeenCalled();
    });

    it("throws when the queue binding does not exist", async () => {
      const ctx = createServiceContext(makeEnv(), makeExecCtx());

      await expect(ctx.enqueue("missing-queue", {})).rejects.toThrow(
        'Queue binding "missing-queue" not found in environment',
      );
    });

    it("sends envelope without scriptName when WORKER_NAME is not set (standalone mode)", async () => {
      const sendFn = vi.fn().mockResolvedValue(undefined);
      const env = {
        R2_BUCKET: { put: vi.fn() } as unknown as R2Bucket,
        AI: { run: vi.fn() } as unknown as Ai,
        "task-queue": { send: sendFn },
      } as unknown as CloudflareBindings;
      const ctx = createServiceContext(env, makeExecCtx());

      await ctx.enqueue("task-queue", { x: 1 });

      expect(sendFn).toHaveBeenCalledOnce();
      expect(sendFn).toHaveBeenCalledWith({
        handler: "task-queue",
        payload: { x: 1 },
      });
    });

    it("propagates errors from queue.send()", async () => {
      const sendFn = vi.fn().mockRejectedValue(new Error("send failed"));
      const env = makeEnv({ "task-queue": { send: sendFn } });
      const ctx = createServiceContext(env, makeExecCtx());

      await expect(ctx.enqueue("task-queue", { x: 1 })).rejects.toThrow(
        "send failed",
      );
    });
  });

  it("all required fields are populated", () => {
    const env = makeEnv();
    const ctx = createServiceContext(env, makeExecCtx());

    // Every field from ServiceContext should be present
    expect(Object.keys(ctx)).toContain("db");
    expect(ctx).toHaveProperty("secrets");
    expect(ctx).toHaveProperty("r2");
    expect(ctx).toHaveProperty("ai");
    expect(ctx).toHaveProperty("env");
    expect(ctx).toHaveProperty("waitUntil");
    expect(ctx).toHaveProperty("enqueue");
    // r2, ai, env should be non-null
    expect(ctx.r2).not.toBeNull();
    expect(ctx.ai).not.toBeNull();
    expect(ctx.env).not.toBeNull();
    expect(typeof ctx.waitUntil).toBe("function");
    expect(typeof ctx.enqueue).toBe("function");
  });
});
