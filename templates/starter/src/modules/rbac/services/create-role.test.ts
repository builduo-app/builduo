import { describe, it, expect, vi } from "vitest";
import { createRole } from "./create-role.js";
import { ServiceError } from "@buildee/framework";
import type { ServiceContext } from "@buildee/framework";

/** Builds a mock ServiceContext with a db that chains insert → values → returning */
function mockCtx(options: {
  returning?: any[];
  throwError?: Error;
}): ServiceContext {
  const returningFn = options.throwError
    ? vi.fn().mockRejectedValue(options.throwError)
    : vi.fn().mockResolvedValue(options.returning ?? []);

  const chain = {
    values: vi.fn().mockReturnValue({ returning: returningFn }),
  };

  const db = {
    insert: vi.fn().mockReturnValue(chain),
  };

  return { db } as unknown as ServiceContext;
}

describe("createRole handler", () => {
  const now = new Date("2024-01-15T10:00:00.000Z");

  it("inserts a role and returns the created record", async () => {
    const ctx = mockCtx({
      returning: [
        {
          id: "aaaa-bbbb-cccc-dddd",
          name: "admin",
          description: "Administrator role",
          createdAt: now,
          updatedAt: now,
        },
      ],
    });

    const result = await createRole.handler(ctx, {
      name: "admin",
      description: "Administrator role",
    });

    expect(result).toEqual({
      id: "aaaa-bbbb-cccc-dddd",
      name: "admin",
      description: "Administrator role",
      createdAt: now.toISOString(),
      updatedAt: now.toISOString(),
    });

    expect((ctx.db as any).insert).toHaveBeenCalledOnce();
  });

  it("inserts a role with null description when not provided", async () => {
    const ctx = mockCtx({
      returning: [
        {
          id: "1111-2222-3333-4444",
          name: "viewer",
          description: null,
          createdAt: now,
          updatedAt: now,
        },
      ],
    });

    const result = await createRole.handler(ctx, { name: "viewer" });

    expect(result.description).toBeNull();
    expect(result.name).toBe("viewer");
  });

  it("throws ServiceError with 409 on duplicate role name (code 23505)", async () => {
    const dbError = new Error("unique constraint violation") as any;
    dbError.code = "23505";
    const ctx = mockCtx({ throwError: dbError });

    await expect(
      createRole.handler(ctx, { name: "admin" }),
    ).rejects.toThrow(ServiceError);

    try {
      await createRole.handler(ctx, { name: "admin" });
    } catch (err) {
      expect(err).toBeInstanceOf(ServiceError);
      expect((err as ServiceError).statusCode).toBe(409);
      expect((err as ServiceError).code).toBe("CONFLICT");
    }
  });

  it("throws ServiceError with 409 on duplicate (message-based detection)", async () => {
    const dbError = new Error("duplicate key value violates unique constraint");
    const ctx = mockCtx({ throwError: dbError });

    await expect(
      createRole.handler(ctx, { name: "admin" }),
    ).rejects.toThrow(ServiceError);
  });

  it("re-throws non-unique errors as-is", async () => {
    const dbError = new Error("connection refused");
    const ctx = mockCtx({ throwError: dbError });

    await expect(
      createRole.handler(ctx, { name: "admin" }),
    ).rejects.toThrow("connection refused");
  });

  it("has correct API exposure config", () => {
    expect(createRole.exposure.api).toEqual({
      path: "/api/rbac/roles",
      method: "POST",
      description: "Create a new role",
      tags: ["rbac"],
      auth: true,
      permission: "rbac:manage-roles",
    });
  });
});
