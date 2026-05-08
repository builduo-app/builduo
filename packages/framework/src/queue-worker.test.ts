import { describe, it, expect, vi, beforeEach } from "vitest";
import { QueueWorker } from "./queue-worker.js";
import { ModuleRegistry } from "./registry.js";
import type { ServiceContext, ServiceDefinition, ModuleConfig } from "./types.js";
import { z } from "zod";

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
