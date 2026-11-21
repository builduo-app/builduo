import { describe, it, expect, vi, beforeEach } from "vitest";
import { QueueWorker } from "./queue-worker.js";
import { ModuleRegistry } from "./registry.js";
import type { ServiceContext, ServiceDefinition, ModuleConfig } from "./types.js";
import { z } from "zod";
import { JOB_SIGNATURE_HEADER, signJob } from "./gateway-contract.js";

const SECRET = "k".repeat(32);
const JOB_ENV = { WORKER_NAME: "app-a", BUILDUO_GATEWAY_SECRET: SECRET } as unknown as CloudflareBindings;
const EXEC = { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext;

/** A /__jobs request as the router sends it, signed as `signer` with `secret`. */
async function jobRequest(handler: string, payload: unknown, opts: { signer?: string; secret?: string; signature?: string | null } = {}) {
  const signature = opts.signature !== undefined
    ? opts.signature
    : await signJob(opts.secret ?? SECRET, opts.signer ?? "app-a", handler, payload);
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (signature) headers[JOB_SIGNATURE_HEADER] = signature;
  return new Request("http://x/__jobs", { method: "POST", headers, body: JSON.stringify({ handler, payload }) });
}

function makeQueueService(
  queueName: string,
  handler: ServiceDefinition["handler"],
): ServiceDefinition {
  return {
    inputSchema: z.object({}),
    outputSchema: z.object({}),
    exposure: { queue: { name: queueName } },
    handler,
  };
}

function makeModule(name: string, services: ServiceDefinition[]): ModuleConfig {
  return { name, env: [], dependencies: [], services };
}

function stubContext(): ServiceContext {
  return {
    db: {},
    r2: {} as R2Bucket,
    ai: {} as Ai,
    env: {} as CloudflareBindings,
    waitUntil: () => {},
    enqueue: async () => {},
  };
}

function makeBatch(
  queueName: string,
  bodies: unknown[],
): MessageBatch {
  return {
    queue: queueName,
    messages: bodies.map((body, i) => ({
      id: `msg-${i}`,
      timestamp: new Date(),
      body,
      attempts: 1,
      ack: vi.fn(),
      retry: vi.fn(),
    })),
  } as unknown as MessageBatch;
}

describe("QueueWorker", () => {
  let registry: ModuleRegistry;
  let createContext: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    registry = new ModuleRegistry();
    createContext = vi.fn(() => stubContext());
  });

  it("routes messages to the handler registered for the queue name", async () => {
    const handler = vi.fn(async () => ({}));
    registry.register(makeModule("mod", [makeQueueService("email-queue", handler)]));

    const worker = new QueueWorker(registry, createContext);
    const batch = makeBatch("email-queue", [{ to: "a@b.com" }]);
    await worker.handleQueue(batch, {} as CloudflareBindings, { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext);

    expect(handler).toHaveBeenCalledOnce();
    expect(handler).toHaveBeenCalledWith(expect.anything(), { to: "a@b.com" });
  });

  it("acks messages after successful processing", async () => {
    const handler = vi.fn(async () => ({}));
    registry.register(makeModule("mod", [makeQueueService("q", handler)]));

    const worker = new QueueWorker(registry, createContext);
    const batch = makeBatch("q", [{ data: 1 }, { data: 2 }]);
    await worker.handleQueue(batch, {} as CloudflareBindings, { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext);

    expect(handler).toHaveBeenCalledTimes(2);
    for (const msg of batch.messages) {
      expect(msg.ack).toHaveBeenCalledOnce();
      expect(msg.retry).not.toHaveBeenCalled();
    }
  });

  it("retries the message and logs on handler error", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const handler = vi.fn(async () => { throw new Error("queue boom"); });
    registry.register(makeModule("mod", [makeQueueService("fail-queue", handler)]));

    const worker = new QueueWorker(registry, createContext);
    const batch = makeBatch("fail-queue", [{ x: 1 }]);
    await worker.handleQueue(batch, {} as CloudflareBindings, { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext);

    expect(batch.messages[0].retry).toHaveBeenCalledOnce();
    expect(batch.messages[0].ack).not.toHaveBeenCalled();

    expect(errorSpy).toHaveBeenCalled();
    const logMessage = errorSpy.mock.calls[0][0] as string;
    expect(logMessage).toContain("QueueWorker");
    expect(logMessage).toContain("fail-queue");
    expect(logMessage).toContain("queue boom");
    expect(logMessage).toMatch(/\d{4}-\d{2}-\d{2}T/);

    errorSpy.mockRestore();
  });

  it("does not invoke handlers for unregistered queue names", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const handler = vi.fn(async () => ({}));
    registry.register(makeModule("mod", [makeQueueService("known-queue", handler)]));

    const worker = new QueueWorker(registry, createContext);
    const batch = makeBatch("unknown-queue", [{ x: 1 }]);
    await worker.handleQueue(batch, {} as CloudflareBindings, { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext);

    expect(handler).not.toHaveBeenCalled();
    expect(createContext).not.toHaveBeenCalled();
    expect(errorSpy).toHaveBeenCalled();
    const logMessage = errorSpy.mock.calls[0][0] as string;
    expect(logMessage).toContain("unknown-queue");

    errorSpy.mockRestore();
  });

  it("runJob returns ok:true and runs the handler for a registered queue", async () => {
    const handler = vi.fn(async () => ({}));
    registry.register(makeModule("mod", [makeQueueService("run-q", handler)]));

    const worker = new QueueWorker(registry, createContext);
    const result = await worker.runJob("run-q", { a: 1 }, stubContext());

    expect(result).toEqual({ ok: true, status: 200 });
    expect(handler).toHaveBeenCalledWith(expect.anything(), { a: 1 });
  });

  it("runJob returns 404 without running any handler for an unknown queue", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const handler = vi.fn(async () => ({}));
    registry.register(makeModule("mod", [makeQueueService("known", handler)]));

    const worker = new QueueWorker(registry, createContext);
    const result = await worker.runJob("nope", {}, stubContext());

    expect(result.ok).toBe(false);
    expect(result.status).toBe(404);
    expect(handler).not.toHaveBeenCalled();
    errorSpy.mockRestore();
  });

  it("runJob returns 500 with the error message when the handler throws", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const handler = vi.fn(async () => { throw new Error("run boom"); });
    registry.register(makeModule("mod", [makeQueueService("boom-q", handler)]));

    const worker = new QueueWorker(registry, createContext);
    const result = await worker.runJob("boom-q", {}, stubContext());

    expect(result.ok).toBe(false);
    expect(result.status).toBe(500);
    expect(result.error).toContain("run boom");
    errorSpy.mockRestore();
  });

  it("handleJobRequest delegates to runJob and maps outcomes to HTTP responses", async () => {
    const handler = vi.fn(async () => ({}));
    registry.register(makeModule("mod", [makeQueueService("http-q", handler)]));

    const worker = new QueueWorker(registry, createContext);
    const res = await worker.handleJobRequest(await jobRequest("http-q", { z: 9 }), JOB_ENV, EXEC);

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ success: true });
    expect(handler).toHaveBeenCalledWith(expect.anything(), { z: 9 });
  });

  it("handleJobRequest returns 404 for an unknown queue name", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    registry.register(makeModule("mod", [makeQueueService("known", vi.fn(async () => ({})))]));

    const worker = new QueueWorker(registry, createContext);
    const res = await worker.handleJobRequest(await jobRequest("missing", {}), JOB_ENV, EXEC);

    expect(res.status).toBe(404);
    errorSpy.mockRestore();
  });

  describe("job signatures (the job queue is shared by every app)", () => {
    const cases: Array<[string, Parameters<typeof jobRequest>[2]]> = [
      ["no signature", { signature: null }],
      ["a malformed signature", { signature: "v1=nothex" }],
      ["another app's job (signed for app-b with app-b's secret)", { signer: "app-b", secret: "b".repeat(32) }],
      ["a job naming this app but signed with another app's secret", { secret: "b".repeat(32) }],
    ];
    for (const [label, opts] of cases) {
      it(`refuses ${label} with 401 and never runs the handler`, async () => {
        const handler = vi.fn(async () => ({}));
        registry.register(makeModule("mod", [makeQueueService("sig-q", handler)]));
        const worker = new QueueWorker(registry, createContext);

        const res = await worker.handleJobRequest(await jobRequest("sig-q", { n: 1 }, opts), JOB_ENV, EXEC);

        expect(res.status).toBe(401);
        expect(handler).not.toHaveBeenCalled();
      });
    }

    it("refuses a payload changed after signing", async () => {
      const handler = vi.fn(async () => ({}));
      registry.register(makeModule("mod", [makeQueueService("sig-q", handler)]));
      const worker = new QueueWorker(registry, createContext);
      const signature = await signJob(SECRET, "app-a", "sig-q", { amount: 1 });

      const res = await worker.handleJobRequest(await jobRequest("sig-q", { amount: 1000 }, { signature }), JOB_ENV, EXEC);

      expect(res.status).toBe(401);
      expect(handler).not.toHaveBeenCalled();
    });

    it("accepts a job signed with the previous secret during a rotation", async () => {
      const handler = vi.fn(async () => ({}));
      registry.register(makeModule("mod", [makeQueueService("sig-q", handler)]));
      const worker = new QueueWorker(registry, createContext);
      const oldSecret = "o".repeat(32);
      const env = { ...JOB_ENV, BUILDUO_GATEWAY_SECRET_PREVIOUS: oldSecret } as unknown as CloudflareBindings;

      const res = await worker.handleJobRequest(await jobRequest("sig-q", {}, { secret: oldSecret }), env, EXEC);

      expect(res.status).toBe(200);
    });

    it("refuses every job when the app has no gateway secret", async () => {
      const handler = vi.fn(async () => ({}));
      registry.register(makeModule("mod", [makeQueueService("sig-q", handler)]));
      const worker = new QueueWorker(registry, createContext);
      const env = { WORKER_NAME: "app-a" } as unknown as CloudflareBindings;

      const res = await worker.handleJobRequest(await jobRequest("sig-q", {}), env, EXEC);

      expect(res.status).toBe(401);
    });
  });

  it("processes each message independently — one failure does not block others", async () => {
    let callCount = 0;
    const handler = vi.fn(async (_ctx: ServiceContext, input: unknown) => {
      callCount++;
      if (callCount === 2) throw new Error("second fails");
      return {};
    });

    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    registry.register(makeModule("mod", [makeQueueService("q", handler)]));

    const worker = new QueueWorker(registry, createContext);
    const batch = makeBatch("q", [{ n: 1 }, { n: 2 }, { n: 3 }]);
    await worker.handleQueue(batch, {} as CloudflareBindings, { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext);

    expect(handler).toHaveBeenCalledTimes(3);
    expect(batch.messages[0].ack).toHaveBeenCalled();
    expect(batch.messages[1].retry).toHaveBeenCalled();
    expect(batch.messages[2].ack).toHaveBeenCalled();

    errorSpy.mockRestore();
  });
});
