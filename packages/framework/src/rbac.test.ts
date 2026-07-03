import { describe, it, expect } from "vitest";
import {
  resolveDataScope,
  hasPermission,
  StaticPermissionResolver,
} from "./rbac.js";
import type { ResolvedPermission } from "./rbac.js";

describe("resolveDataScope", () => {
  it("returns 'own' when only own-scoped grants match", () => {
    const granted: ResolvedPermission[] = [
      { action: "tasks:list", dataScope: "own" },
      { action: "tasks:create", dataScope: "all" },
    ];
    expect(resolveDataScope(granted, "tasks:list")).toBe("own");
  });

  it("returns 'all' when any matching grant has scope 'all'", () => {
    const granted: ResolvedPermission[] = [
      { action: "tasks:list", dataScope: "own" },
      { action: "tasks:list", dataScope: "all" }, // second role grants broader scope
    ];
    expect(resolveDataScope(granted, "tasks:list")).toBe("all");
  });

  it("wildcard module grant with 'all' scope wins", () => {
    const granted: ResolvedPermission[] = [
      { action: "tasks:*", dataScope: "all" },
    ];
    expect(resolveDataScope(granted, "tasks:list")).toBe("all");
  });

  it("wildcard module grant with 'own' scope returns 'own'", () => {
    const granted: ResolvedPermission[] = [
      { action: "tasks:*", dataScope: "own" },
    ];
    expect(resolveDataScope(granted, "tasks:list")).toBe("own");
  });

  it("returns 'own' when no grants match (fallback)", () => {
    const granted: ResolvedPermission[] = [
      { action: "users:list", dataScope: "all" },
    ];
    expect(resolveDataScope(granted, "tasks:list")).toBe("own");
  });
});

describe("StaticPermissionResolver", () => {
  it("resolvePermissionsWithScope returns scoped entries", async () => {
    const scoped = new Map<string, ResolvedPermission[]>([
      ["user-1", [{ action: "tasks:list", dataScope: "own" }]],
      ["user-2", [{ action: "tasks:list", dataScope: "all" }]],
    ]);
    const resolver = new StaticPermissionResolver(new Map(), scoped);

    expect(await resolver.resolvePermissionsWithScope("user-1")).toEqual([
      { action: "tasks:list", dataScope: "own" },
    ]);
    expect(await resolver.resolvePermissionsWithScope("user-2")).toEqual([
      { action: "tasks:list", dataScope: "all" },
    ]);
    // Unknown user gets empty
    expect(await resolver.resolvePermissionsWithScope("user-x")).toEqual([]);
  });

  it("falls back to 'all' scope when no scoped map provided", async () => {
    const flat = new Map([["user-1", ["tasks:list", "tasks:create"]]]);
    const resolver = new StaticPermissionResolver(flat);

    const result = await resolver.resolvePermissionsWithScope("user-1");
    expect(result).toEqual([
      { action: "tasks:list", dataScope: "all" },
      { action: "tasks:create", dataScope: "all" },
    ]);
  });
});
