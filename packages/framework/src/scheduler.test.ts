import { describe, it, expect, vi, beforeEach } from "vitest";
import { Scheduler } from "./scheduler.js";
import { ModuleRegistry } from "./registry.js";
import type { ServiceContext, ServiceDefinition, ModuleConfig } from "./types.js";
import { z } from "zod";

function makeScheduledService(
  cron: string,
  handler: ServiceDefinition["handler"],
): ServiceDefinition {
  return {
    inputSchema: z.object({}),
    outputSchema: z.object({}),
    exposure: { schedule: { cron } },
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

describe("Scheduler", () => {
  let registry: ModuleRegistry;
  let createContext: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    registry = new ModuleRegistry();
    createContext = vi.fn(() => stubContext());
  });

  it("invokes the handler whose cron matches the controller", async () => {
    const handler = vi.fn(async () => ({}));
    registry.register(makeModule("mod", [makeScheduledService("*/5 * * * *", handler)]));

    const scheduler = new Scheduler(registry, createContext);
    await scheduler.handleScheduled(
      { cron: "*/5 * * * *", scheduledTime: Date.now(), noRetry: () => {} },
      {} as CloudflareBindings,
      { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext,
    );

    expect(handler).toHaveBeenCalledOnce();
  });

  it("does not invoke handlers with non-matching cron", async () => {
    const matchHandler = vi.fn(async () => ({}));
    const noMatchHandler = vi.fn(async () => ({}));

    registry.register(
      makeModule("mod", [
        makeScheduledService("*/5 * * * *", matchHandler),
        makeScheduledService("0 0 * * *", noMatchHandler),
      ]),
    );

    const scheduler = new Scheduler(registry, createContext);
    await scheduler.handleScheduled(
      { cron: "*/5 * * * *", scheduledTime: Date.now(), noRetry: () => {} },
      {} as CloudflareBindings,
      { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext,
    );

    expect(matchHandler).toHaveBeenCalledOnce();
    expect(noMatchHandler).not.toHaveBeenCalled();
  });

  it("catches handler errors and logs without crashing", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const failHandler = vi.fn(async () => {
      throw new Error("cron boom");
    });

    registry.register(makeModule("mod", [makeScheduledService("*/5 * * * *", failHandler)]));

    const scheduler = new Scheduler(registry, createContext);

    // Should not throw
    await scheduler.handleScheduled(
      { cron: "*/5 * * * *", scheduledTime: Date.now(), noRetry: () => {} },
      {} as CloudflareBindings,
      { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext,
    );

    expect(errorSpy).toHaveBeenCalled();
    const logMessage = errorSpy.mock.calls[0][0] as string;
    expect(logMessage).toContain("Scheduler");
    expect(logMessage).toContain("cron boom");
    // Timestamp check — ISO format present
    expect(logMessage).toMatch(/\d{4}-\d{2}-\d{2}T/);

    errorSpy.mockRestore();
  });

  it("logs the service cron as identifier when no mcp name", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const failHandler = vi.fn(async () => {
      throw new Error("fail");
    });

    registry.register(makeModule("mod", [makeScheduledService("0 */2 * * *", failHandler)]));

    const scheduler = new Scheduler(registry, createContext);
    await scheduler.handleScheduled(
      { cron: "0 */2 * * *", scheduledTime: Date.now(), noRetry: () => {} },
      {} as CloudflareBindings,
      { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext,
    );

    const logMessage = errorSpy.mock.calls[0][0] as string;
    expect(logMessage).toContain("0 */2 * * *");

    errorSpy.mockRestore();
  });

  it("handles no matching services gracefully", async () => {
    registry.register(makeModule("mod", [makeScheduledService("0 0 * * *", async () => ({}))]));

    const scheduler = new Scheduler(registry, createContext);

    // No matching cron — should complete without error
    await scheduler.handleScheduled(
      { cron: "*/10 * * * *", scheduledTime: Date.now(), noRetry: () => {} },
      {} as CloudflareBindings,
      { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext,
    );

    expect(createContext).not.toHaveBeenCalled();
  });
});
