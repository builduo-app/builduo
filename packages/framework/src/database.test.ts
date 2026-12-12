import { describe, it, expect, vi } from "vitest";
import { aggregateSchemas } from "./database.js";
import { ModuleRegistry } from "./registry.js";

// We test createDrizzleClient by mocking the drizzle-orm import
vi.mock("drizzle-orm/postgres-js", () => ({
  drizzle: vi.fn((connectionString: string) => ({
    __mock: true,
    connectionString,
  })),
}));

describe("createDrizzleClient", () => {
  it("calls drizzle with the DATABASE_URL from env", async () => {
    // Import after mock is set up
    const { drizzle } = await import("drizzle-orm/postgres-js");
    const { createDrizzleClient } = await import("./database.js");

    const env = { DATABASE_URL: "postgres://user:pass@host:5432/mydb" };
    const client = createDrizzleClient(env);

    expect(drizzle).toHaveBeenCalledWith("postgres://user:pass@host:5432/mydb");
    expect(client).toBeDefined();
  });

  it("passes different connection strings correctly", async () => {
    const { drizzle } = await import("drizzle-orm/postgres-js");
    const { createDrizzleClient } = await import("./database.js");

    const env = { DATABASE_URL: "postgres://other@localhost/testdb" };
    createDrizzleClient(env);

    expect(drizzle).toHaveBeenCalledWith("postgres://other@localhost/testdb");
  });

  it("prefers a Hyperdrive binding named HYPERDRIVE over DATABASE_URL", async () => {
    const { drizzle } = await import("drizzle-orm/postgres-js");
    const { createDrizzleClient, databaseUrl } = await import("./database.js");

    const env = { DATABASE_URL: "postgres://direct@db/app", HYPERDRIVE: { connectionString: "postgres://pooled@hyperdrive.local/app" } };
    createDrizzleClient(env);

    expect(drizzle).toHaveBeenCalledWith("postgres://pooled@hyperdrive.local/app");
    expect(databaseUrl({ HYPERDRIVE: { connectionString: "postgres://h/app" } })).toBe("postgres://h/app");
    expect(databaseUrl({})).toBeNull();
  });
});

describe("aggregateSchemas", () => {
  it("returns empty object when no schemas are registered", () => {
    const registry = new ModuleRegistry();
    const result = aggregateSchemas(registry);
    expect(result).toEqual({});
  });

  it("merges schemas from a single module", () => {
    const registry = new ModuleRegistry();
    registry.setDrizzleSchemas("tasks", {
      tasksTable: { name: "tasks" },
      tagsTable: { name: "tags" },
    });

    const result = aggregateSchemas(registry);
    expect(result).toEqual({
      tasksTable: { name: "tasks" },
      tagsTable: { name: "tags" },
    });
  });

  it("merges schemas from multiple modules", () => {
    const registry = new ModuleRegistry();
    registry.setDrizzleSchemas("tasks", {
      tasksTable: { name: "tasks" },
    });
    registry.setDrizzleSchemas("users", {
      usersTable: { name: "users" },
    });

    const result = aggregateSchemas(registry);
    expect(result).toEqual({
      tasksTable: { name: "tasks" },
      usersTable: { name: "users" },
    });
  });

  it("later module schemas override earlier ones with same key", () => {
    const registry = new ModuleRegistry();
    registry.setDrizzleSchemas("moduleA", {
      sharedTable: { name: "from-a" },
    });
    registry.setDrizzleSchemas("moduleB", {
      sharedTable: { name: "from-b" },
    });

    const result = aggregateSchemas(registry);
    // The last module's schema wins for overlapping keys
    expect(result.sharedTable).toEqual({ name: "from-b" });
  });

  it("handles modules with empty schema objects", () => {
    const registry = new ModuleRegistry();
    registry.setDrizzleSchemas("empty", {});
    registry.setDrizzleSchemas("tasks", {
      tasksTable: { name: "tasks" },
    });

    const result = aggregateSchemas(registry);
    expect(result).toEqual({
      tasksTable: { name: "tasks" },
    });
  });
});

describe("D1", () => {
  const fakeD1 = () => ({ prepare: () => ({}), batch: async () => [], exec: async () => ({}), dump: async () => new ArrayBuffer(0) });

  it("uses a D1 binding named DB when there's no Postgres, and Postgres when there is", async () => {
    const { databaseFromEnv, isD1Client } = await import("./database.js");
    const d1 = databaseFromEnv({ DB: fakeD1() });
    expect(d1).not.toBeNull();
    expect(isD1Client(d1)).toBe(true);
    const pg = databaseFromEnv({ DB: fakeD1(), DATABASE_URL: "postgres://u@h/db" });
    expect(isD1Client(pg)).toBe(false);
    expect(databaseFromEnv({ DB: "not a binding" })).toBeNull();
  });

  it("ctx.vectors on D1 throws an error that says it needs Postgres", async () => {
    const { createD1Client } = await import("./database.js");
    const { createServiceContext } = await import("./context.js");
    const ctx = createServiceContext({} as never, { waitUntil() {} } as never, { db: createD1Client(fakeD1() as never) });
    expect(ctx.db).toBeDefined();
    await expect((ctx.vectors as unknown as { query: (v: number[]) => Promise<unknown> }).query([1, 2])).rejects.toThrow(/needs Postgres/);
  });
});
