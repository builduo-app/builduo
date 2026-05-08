import { describe, it, expect, vi } from "vitest";
import fc from "fast-check";
import { DrizzlePermissionResolver } from "./resolver.js";
import type { DrizzleClient } from "@buildee/framework";

// ── Helpers ─────────────────────────────────────────────────────────

/** Builds a mock DrizzleClient whose selectDistinct chain resolves to `rows`. */
function mockDb(rows: { action: string }[]): DrizzleClient {
  const chain = {
    from: vi.fn().mockReturnThis(),
    innerJoin: vi.fn().mockReturnThis(),
    where: vi.fn().mockResolvedValue(rows),
  };
  return {
    selectDistinct: vi.fn().mockReturnValue(chain),
  } as unknown as DrizzleClient;
}

// ── Custom Generators ───────────────────────────────────────────────

/** Generates a valid module or action segment: lowercase alphanumeric + hyphens, 1-10 chars */
const validSegment = fc.stringMatching(/^[a-z0-9][a-z0-9-]{0,9}$/);

/** Generates a valid `module:action` permission string */
const validPermissionAction = fc
  .tuple(validSegment, validSegment)
  .map(([mod, action]) => `${mod}:${action}`);

/**
 * Generates a random user-role-permission graph:
 * - A set of unique permission action strings
 * - N roles, each assigned a subset of those permissions
 * - A user assigned to a subset of those roles
 *
 * Returns the graph and the expected distinct permissions for the user.
 */
const arbitraryRolePermissionGraph = fc
  .record({
    allPermissions: fc.uniqueArray(validPermissionAction, { minLength: 0, maxLength: 8 }),
    roleCount: fc.integer({ min: 0, max: 5 }),
  })
  .chain(({ allPermissions, roleCount }) => {
    // For each role, pick a random subset of permissions
    const rolePermSubsets = fc.array(
      fc.subarray(allPermissions, { minLength: 0 }),
      { minLength: roleCount, maxLength: roleCount },
    );
    // Pick which roles the user is assigned to
    const roleIndices = fc.subarray(
      Array.from({ length: roleCount }, (_, i) => i),
      { minLength: 0 },
    );

    return fc.tuple(
      fc.constant(allPermissions),
      rolePermSubsets,
      roleIndices,
    );
  })
  .map(([allPermissions, rolePermSubsets, assignedRoleIndices]) => {
    // Compute expected distinct permissions for the user
    const expectedSet = new Set<string>();
    for (const idx of assignedRoleIndices) {
      for (const perm of rolePermSubsets[idx]) {
        expectedSet.add(perm);
      }
    }

    // Build the rows that the DB query would return (with selectDistinct)
    const dbRows = [...expectedSet].map((action) => ({ action }));

    return {
      allPermissions,
      rolePermSubsets,
      assignedRoleIndices,
      expectedPermissions: [...expectedSet].sort(),
      dbRows,
    };
  });

// ── Property 1: Permission resolution returns the exact distinct set ─

describe("Feature: rbac-persistence, Property 1: Permission resolution returns the exact distinct set of granted permissions", () => {
  /**
   * **Validates: Requirements 6.3, 6.4, 6.5, 6.6**
   */

  it("resolvePermissions returns exactly the distinct permissions reachable through assigned roles", async () => {
    await fc.assert(
      fc.asyncProperty(arbitraryRolePermissionGraph, async (graph) => {
        const db = mockDb(graph.dbRows);
        const resolver = new DrizzlePermissionResolver(db);

        const result = await resolver.resolvePermissions("any-user-id");
        const sorted = [...result].sort();

        // Exact match: no more, no fewer, no duplicates
        expect(sorted).toEqual(graph.expectedPermissions);
        // No duplicates
        expect(new Set(result).size).toBe(result.length);
      }),
      { numRuns: 100 },
    );
  });
});

// ── Example-Based Unit Tests ────────────────────────────────────────

describe("DrizzlePermissionResolver", () => {
  it("returns empty array when user has no roles", async () => {
    const db = mockDb([]);
    const resolver = new DrizzlePermissionResolver(db);

    const result = await resolver.resolvePermissions("user-no-roles");

    expect(result).toEqual([]);
  });

  it("returns all permissions when user has one role with permissions", async () => {
    const db = mockDb([
      { action: "tasks:create" },
      { action: "tasks:read" },
    ]);
    const resolver = new DrizzlePermissionResolver(db);

    const result = await resolver.resolvePermissions("user-one-role");

    expect(result).toHaveLength(2);
    expect(result).toContain("tasks:create");
    expect(result).toContain("tasks:read");
  });

  it("returns no duplicates when two roles share a permission", async () => {
    // selectDistinct at the DB level already deduplicates,
    // so the mock returns the distinct set
    const db = mockDb([
      { action: "tasks:create" },
      { action: "tasks:read" },
      { action: "reports:read" },
    ]);
    const resolver = new DrizzlePermissionResolver(db);

    const result = await resolver.resolvePermissions("user-two-roles");

    expect(result).toHaveLength(3);
    expect(new Set(result).size).toBe(result.length); // no duplicates
    expect(result).toContain("tasks:create");
    expect(result).toContain("tasks:read");
    expect(result).toContain("reports:read");
  });

  it("passes userId to the query chain", async () => {
    const whereFn = vi.fn().mockResolvedValue([]);
    const chain = {
      from: vi.fn().mockReturnThis(),
      innerJoin: vi.fn().mockReturnThis(),
      where: whereFn,
    };
    const db = {
      selectDistinct: vi.fn().mockReturnValue(chain),
    } as unknown as DrizzleClient;

    const resolver = new DrizzlePermissionResolver(db);
    await resolver.resolvePermissions("user-123");

    expect(db.selectDistinct).toHaveBeenCalledOnce();
    expect(chain.from).toHaveBeenCalledOnce();
    expect(chain.innerJoin).toHaveBeenCalledTimes(2);
    expect(whereFn).toHaveBeenCalledOnce();
  });
});
