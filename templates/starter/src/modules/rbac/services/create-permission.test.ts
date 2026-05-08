import { describe, it, expect, vi } from "vitest";
import { createPermission } from "./create-permission.js";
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

describe("createPermission handler", () => {
  it("inserts a permission and returns the created record", async () => {
    const ctx = mockCtx({
      returning: [
        {
          id: "aaaa-bbbb-cccc-dddd",
          action: "tasks:create",
          description: "Create tasks",
        },
      ],
    });

    const result = await createPermission.handler(ctx, {
      action: "tasks:create",
      description: "Create tasks",
    });

    expect(result).toEqual({
      id: "aaaa-bbbb-cccc-dddd",
      action: "tasks:create",
      description: "Create tasks",
    });

    expect((ctx.db as any).insert).toHaveBeenCalledOnce();
  });

  it("inserts a permission with null description when not provided", async () => {
    const ctx = mockCtx({
      returning: [
        {
          id: "1111-2222-3333-4444",
          action: "tasks:read",
          description: null,
        },
      ],
    });

    const result = await createPermission.handler(ctx, { action: "tasks:read" });

    expect(result.description).toBeNull();
    expect(result.action).toBe("tasks:read");
  });

  it("accepts wildcard permission format (module:*)", async () => {
    const ctx = mockCtx({
      returning: [
        {
          id: "5555-6666-7777-8888",
          action: "tasks:*",
          description: "Full tasks access",
        },
      ],
    });

    const result = await createPermission.handler(ctx, {
      action: "tasks:*",
      description: "Full tasks access",
    });

    expect(result.action).toBe("tasks:*");
  });

  it("throws ServiceError with 400 for invalid permission format", async () => {
    const ctx = mockCtx({ returning: [] });

    await expect(
      createPermission.handler(ctx, { action: "invalid" }),
    ).rejects.toThrow(ServiceError);

    try {
      await createPermission.handler(ctx, { action: "invalid" });
    } catch (err) {
      expect(err).toBeInstanceOf(ServiceError);
      expect((err as ServiceError).statusCode).toBe(400);
      expect((err as ServiceError).code).toBe("VALIDATION_ERROR");
      expect((err as ServiceError).message).toBe(
        "Invalid permission format. Must be module:action or module:*",
      );
    }
  });

  it("throws ServiceError with 400 for uppercase action", async () => {
    const ctx = mockCtx({ returning: [] });

    await expect(
      createPermission.handler(ctx, { action: "Tasks:Create" }),
    ).rejects.toThrow(ServiceError);
  });

  it("throws ServiceError with 409 on duplicate permission action (code 23505)", async () => {
    const dbError = new Error("unique constraint violation") as any;
    dbError.code = "23505";
    const ctx = mockCtx({ throwError: dbError });

    await expect(
      createPermission.handler(ctx, { action: "tasks:create" }),
    ).rejects.toThrow(ServiceError);

    try {
      await createPermission.handler(ctx, { action: "tasks:create" });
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
      createPermission.handler(ctx, { action: "tasks:create" }),
    ).rejects.toThrow(ServiceError);
  });

  it("re-throws non-unique errors as-is", async () => {
    const dbError = new Error("connection refused");
    const ctx = mockCtx({ throwError: dbError });

    await expect(
      createPermission.handler(ctx, { action: "tasks:create" }),
    ).rejects.toThrow("connection refused");
  });

  it("has correct API exposure config", () => {
    expect(createPermission.exposure.api).toEqual({
      path: "/api/rbac/permissions",
      method: "POST",
      description: "Create a new permission",
      tags: ["rbac"],
      auth: true,
      permission: "rbac:manage-roles",
    });
  });
});
