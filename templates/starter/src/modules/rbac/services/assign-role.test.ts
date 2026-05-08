import { describe, it, expect, vi } from "vitest";
import { assignRole } from "./assign-role.js";
import { ServiceError } from "@buildee/framework";
import type { ServiceContext } from "@buildee/framework";

const now = new Date("2024-01-15T10:00:00.000Z");

/**
 * Builds a mock ServiceContext whose db handles both:
 *   select().from().where()  — existence checks (called up to 2 times)
 *   insert().values().returning() — the actual insert
 */
function mockCtx(options: {
  selectResults?: any[][];
  insertReturning?: any[];
  insertError?: Error;
}): ServiceContext {
  const { selectResults = [], insertReturning = [], insertError } = options;

  let selectCallIndex = 0;

  const whereFn = vi.fn().mockImplementation(() => {
    const result = selectResults[selectCallIndex] ?? [];
    selectCallIndex++;
    return Promise.resolve(result);
  });

  const fromFn = vi.fn().mockReturnValue({ where: whereFn });
  const selectFn = vi.fn().mockReturnValue({ from: fromFn });

  const returningFn = insertError
    ? vi.fn().mockRejectedValue(insertError)
    : vi.fn().mockResolvedValue(insertReturning);

  const valuesFn = vi.fn().mockReturnValue({ returning: returningFn });
  const insertFn = vi.fn().mockReturnValue({ values: valuesFn });

  const db = {
    select: selectFn,
    insert: insertFn,
  };

  return { db } as unknown as ServiceContext;
}

describe("assignRole handler", () => {
  it("assigns a role to a user and returns 201 shape", async () => {
    const ctx = mockCtx({
      selectResults: [
        [{ id: "user-1", email: "test@example.com" }],  // user exists
        [{ id: "role-1", name: "admin" }],                // role exists
      ],
      insertReturning: [
        { userId: "user-1", roleId: "role-1", assignedAt: now },
      ],
    });

    const result = await assignRole.handler(ctx, {
      user_id: "user-1",
      role_id: "role-1",
    });

    expect(result).toEqual({
      user_id: "user-1",
      role_id: "role-1",
      assigned_at: now.toISOString(),
    });

    expect((ctx.db as any).select).toHaveBeenCalledTimes(2);
    expect((ctx.db as any).insert).toHaveBeenCalledOnce();
  });

  it("throws 404 when user does not exist", async () => {
    const ctx = mockCtx({
      selectResults: [
        [],  // user not found
      ],
    });

    try {
      await assignRole.handler(ctx, {
        user_id: "missing-user",
        role_id: "role-1",
      });
      expect.fail("should have thrown");
    } catch (err) {
      expect(err).toBeInstanceOf(ServiceError);
      expect((err as ServiceError).statusCode).toBe(404);
      expect((err as ServiceError).message).toBe("User not found");
    }
  });

  it("throws 404 when role does not exist", async () => {
    const ctx = mockCtx({
      selectResults: [
        [{ id: "user-1", email: "test@example.com" }],  // user exists
        [],                                                // role not found
      ],
    });

    try {
      await assignRole.handler(ctx, {
        user_id: "user-1",
        role_id: "missing-role",
      });
      expect.fail("should have thrown");
    } catch (err) {
      expect(err).toBeInstanceOf(ServiceError);
      expect((err as ServiceError).statusCode).toBe(404);
      expect((err as ServiceError).message).toBe("Role not found");
    }
  });

  it("throws 409 on duplicate assignment (code 23505)", async () => {
    const dbError = new Error("unique constraint violation") as any;
    dbError.code = "23505";

    const ctx = mockCtx({
      selectResults: [
        [{ id: "user-1" }],
        [{ id: "role-1" }],
      ],
      insertError: dbError,
    });

    try {
      await assignRole.handler(ctx, {
        user_id: "user-1",
        role_id: "role-1",
      });
      expect.fail("should have thrown");
    } catch (err) {
      expect(err).toBeInstanceOf(ServiceError);
      expect((err as ServiceError).statusCode).toBe(409);
      expect((err as ServiceError).code).toBe("CONFLICT");
      expect((err as ServiceError).message).toBe("Role already assigned to user");
    }
  });

  it("re-throws non-unique errors as-is", async () => {
    const dbError = new Error("connection refused");

    const ctx = mockCtx({
      selectResults: [
        [{ id: "user-1" }],
        [{ id: "role-1" }],
      ],
      insertError: dbError,
    });

    await expect(
      assignRole.handler(ctx, {
        user_id: "user-1",
        role_id: "role-1",
      }),
    ).rejects.toThrow("connection refused");
  });

  it("has correct API exposure config", () => {
    expect(assignRole.exposure.api).toEqual({
      path: "/api/rbac/users/roles",
      method: "POST",
      description: "Assign a role to a user",
      tags: ["rbac"],
      auth: true,
      permission: "rbac:manage-roles",
    });
  });
});
