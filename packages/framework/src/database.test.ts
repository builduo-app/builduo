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
