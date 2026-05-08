import { describe, it, expect, vi } from "vitest";
import { listRoles } from "./list-roles.js";
import type { ServiceContext } from "@buildee/framework";

/** Builds a mock ServiceContext with a db that chains select → from */
function mockCtx(rows: any[]): ServiceContext {
  const chain = {
    from: vi.fn().mockResolvedValue(rows),
  };

  const db = {
    select: vi.fn().mockReturnValue(chain),
  };

  return { db } as unknown as ServiceContext;
}

describe("listRoles handler", () => {
  const now = new Date("2024-01-15T10:00:00.000Z");

  it("returns all roles from the database", async () => {
    const ctx = mockCtx([
      {
        id: "aaaa-bbbb-cccc-dddd",
        name: "admin",
        description: "Administrator",
        createdAt: now,
        updatedAt: now,
      },
      {
        id: "1111-2222-3333-4444",
        name: "viewer",
        description: null,
        createdAt: now,
        updatedAt: now,
      },
    ]);

    const result = await listRoles.handler(ctx, {});

    expect(result.roles).toHaveLength(2);
    expect(result.roles[0]).toEqual({
      id: "aaaa-bbbb-cccc-dddd",
      name: "admin",
      description: "Administrator",
      createdAt: now.toISOString(),
      updatedAt: now.toISOString(),
    });
    expect(result.roles[1]).toEqual({
      id: "1111-2222-3333-4444",
      name: "viewer",
      description: null,
      createdAt: now.toISOString(),
      updatedAt: now.toISOString(),
    });
  });

  it("returns empty array when no roles exist", async () => {
    const ctx = mockCtx([]);

    const result = await listRoles.handler(ctx, {});

    expect(result.roles).toEqual([]);
  });

  it("has correct API exposure config", () => {
    expect(listRoles.exposure.api).toEqual({
      path: "/api/rbac/roles",
      method: "GET",
      description: "List all roles",
      tags: ["rbac"],
      auth: true,
      permission: "rbac:manage-roles",
    });
  });
});
