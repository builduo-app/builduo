import { describe, it, expect, vi } from "vitest";
import { listPermissions } from "./list-permissions.js";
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

describe("listPermissions handler", () => {
  it("returns all permissions from the database", async () => {
    const ctx = mockCtx([
      {
        id: "aaaa-bbbb-cccc-dddd",
        action: "tasks:create",
        description: "Create tasks",
      },
      {
        id: "1111-2222-3333-4444",
        action: "tasks:read",
        description: null,
      },
    ]);

    const result = await listPermissions.handler(ctx, {});

    expect(result.permissions).toHaveLength(2);
    expect(result.permissions[0]).toEqual({
      id: "aaaa-bbbb-cccc-dddd",
      action: "tasks:create",
      description: "Create tasks",
    });
    expect(result.permissions[1]).toEqual({
      id: "1111-2222-3333-4444",
      action: "tasks:read",
      description: null,
    });
  });

  it("returns empty array when no permissions exist", async () => {
    const ctx = mockCtx([]);

    const result = await listPermissions.handler(ctx, {});

    expect(result.permissions).toEqual([]);
  });

  it("has correct API exposure config", () => {
    expect(listPermissions.exposure.api).toEqual({
      path: "/api/rbac/permissions",
      method: "GET",
      description: "List all permissions",
      tags: ["rbac"],
      auth: true,
      permission: "rbac:manage-roles",
    });
  });
});
