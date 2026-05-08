import { describe, it, expect, vi } from "vitest";
import { assignPermission } from "./assign-permission.js";
import { ServiceError } from "@buildee/framework";
import type { ServiceContext } from "@buildee/framework";

const now = new Date("2024-01-15T10:00:00.000Z");

/**
 * Builds a mock ServiceContext whose db handles both:
 *   select().from().where()  — existence checks (called up to 2 times)
 *   insert().values().returning() — the actual insert
 */
function mockCtx(options: {
  selectResults?: any[][];   // array of results for successive select calls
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

describe("assignPermission handler", () => {
  it("assigns a permission to a role and returns 201 shape", async () => {
    const ctx = mockCtx({
      selectResults: [
        [{ id: "role-1", name: "admin" }],       // role exists
        [{ id: "perm-1", action: "tasks:create" }], // permission exists
      ],
      insertReturning: [
        { roleId: "role-1", permissionId: "perm-1", assignedAt: now },
      ],
    });

    const result = await assignPermission.handler(ctx, {
      role_id: "role-1",
      permission_id: "perm-1",
    });

    expect(result).toEqual({
      role_id: "role-1",
      permission_id: "perm-1",
      assigned_at: now.toISOString(),
    });

    expect((ctx.db as any).select).toHaveBeenCalledTimes(2);
    expect((ctx.db as any).insert).toHaveBeenCalledOnce();
  });

  it("throws 404 when role does not exist", async () => {
    const ctx = mockCtx({
      selectResults: [
        [],  // role not found
      ],
    });

    try {
      await assignPermission.handler(ctx, {
        role_id: "missing-role",
        permission_id: "perm-1",
      });
      expect.fail("should have thrown");
    } catch (err) {
      expect(err).toBeInstanceOf(ServiceError);
      expect((err as ServiceError).statusCode).toBe(404);
      expect((err as ServiceError).message).toBe("Role not found");
    }
  });

  it("throws 404 when permission does not exist", async () => {
    const ctx = mockCtx({
      selectResults: [
        [{ id: "role-1", name: "admin" }],  // role exists
        [],                                   // permission not found
      ],
    });

    try {
      await assignPermission.handler(ctx, {
        role_id: "role-1",
        permission_id: "missing-perm",
      });
      expect.fail("should have thrown");
    } catch (err) {
      expect(err).toBeInstanceOf(ServiceError);
      expect((err as ServiceError).statusCode).toBe(404);
      expect((err as ServiceError).message).toBe("Permission not found");
    }
  });

  it("throws 409 on duplicate assignment (code 23505)", async () => {
    const dbError = new Error("unique constraint violation") as any;
    dbError.code = "23505";

    const ctx = mockCtx({
      selectResults: [
        [{ id: "role-1" }],
        [{ id: "perm-1" }],
      ],
      insertError: dbError,
    });

    try {
      await assignPermission.handler(ctx, {
        role_id: "role-1",
        permission_id: "perm-1",
      });
      expect.fail("should have thrown");
    } catch (err) {
      expect(err).toBeInstanceOf(ServiceError);
      expect((err as ServiceError).statusCode).toBe(409);
      expect((err as ServiceError).code).toBe("CONFLICT");
      expect((err as ServiceError).message).toBe("Permission already assigned to role");
    }
  });

  it("re-throws non-unique errors as-is", async () => {
    const dbError = new Error("connection refused");

    const ctx = mockCtx({
      selectResults: [
        [{ id: "role-1" }],
        [{ id: "perm-1" }],
      ],
      insertError: dbError,
    });

    await expect(
      assignPermission.handler(ctx, {
        role_id: "role-1",
        permission_id: "perm-1",
      }),
    ).rejects.toThrow("connection refused");
  });

  it("has correct API exposure config", () => {
    expect(assignPermission.exposure.api).toEqual({
      path: "/api/rbac/roles/permissions",
      method: "POST",
      description: "Assign a permission to a role",
      tags: ["rbac"],
      auth: true,
      permission: "rbac:manage-roles",
    });
  });
});
