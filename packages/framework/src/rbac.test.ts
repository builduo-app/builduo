import { describe, it, expect } from "vitest";
import fc from "fast-check";
import { isValidPermission, hasPermission, PERMISSION_PATTERN, WILDCARD_PERMISSION_PATTERN } from "./rbac.js";

// ── Custom Generators ───────────────────────────────────────────────

/** Generates a valid module or action name: lowercase alphanumeric + hyphens, 1-20 chars */
const validModuleName = fc.stringMatching(/^[a-z0-9-]{1,20}$/);
const validActionName = fc.stringMatching(/^[a-z0-9-]{1,20}$/);

/** Generates a valid `module:action` permission string */
const validPermission = fc
  .tuple(validModuleName, validActionName)
  .map(([mod, action]) => `${mod}:${action}`);

/** Generates a valid `module:*` wildcard permission string */
const validWildcardPermission = validModuleName.map((mod) => `${mod}:*`);

// ── Property 1: Permission string validation accepts only valid formats ─

describe("Feature: rbac-authorization, Property 1: Permission string validation accepts only valid formats", () => {
  /**
   * **Validates: Requirements 1.2, 2.1, 2.2**
   */

  it("accepts all valid module:action permission strings", () => {
    fc.assert(
      fc.property(validPermission, (perm) => {
        expect(isValidPermission(perm)).toBe(true);
      }),
      { numRuns: 200 },
    );
  });

  it("accepts all valid module:* wildcard permission strings", () => {
    fc.assert(
      fc.property(validWildcardPermission, (perm) => {
        expect(isValidPermission(perm)).toBe(true);
      }),
      { numRuns: 200 },
    );
  });

  it("rejects strings with uppercase characters", () => {
    const upperChar = fc.constantFrom(..."ABCDEFGHIJKLMNOPQRSTUVWXYZ");
    const upperCasePerm = fc
      .tuple(validModuleName, upperChar, validActionName)
      .map(([mod, upper, action]) => `${mod}${upper}:${action}`);

    fc.assert(
      fc.property(upperCasePerm, (perm) => {
        expect(isValidPermission(perm)).toBe(false);
      }),
      { numRuns: 200 },
    );
  });

  it("rejects strings with multiple colons", () => {
    const multiColonPerm = fc
      .tuple(validModuleName, validActionName, validActionName)
      .map(([a, b, c]) => `${a}:${b}:${c}`);

    fc.assert(
      fc.property(multiColonPerm, (perm) => {
        expect(isValidPermission(perm)).toBe(false);
      }),
      { numRuns: 200 },
    );
  });

  it("rejects strings with empty segments", () => {
    const emptyModulePerm = validActionName.map((action) => `:${action}`);
    const emptyActionPerm = validModuleName.map((mod) => `${mod}:`);
    const bothEmpty = fc.constant(":");

    fc.assert(
      fc.property(emptyModulePerm, (perm) => {
        expect(isValidPermission(perm)).toBe(false);
      }),
      { numRuns: 100 },
    );

    fc.assert(
      fc.property(emptyActionPerm, (perm) => {
        expect(isValidPermission(perm)).toBe(false);
      }),
      { numRuns: 100 },
    );

    fc.assert(
      fc.property(bothEmpty, (perm) => {
        expect(isValidPermission(perm)).toBe(false);
      }),
    );
  });

  it("rejects strings with special characters (not lowercase alphanumeric or hyphens)", () => {
    const specialChar = fc.constantFrom("!", "@", "#", "$", "%", "^", "&", "(", ")", " ", "_", ".", "/", "+", "=");

    const permWithSpecialChars = fc
      .tuple(validModuleName, specialChar, validActionName)
      .map(([mod, special, action]) => `${mod}${special}:${action}`);

    fc.assert(
      fc.property(permWithSpecialChars, (perm) => {
        expect(isValidPermission(perm)).toBe(false);
      }),
      { numRuns: 200 },
    );
  });

  it("rejects strings with no colon separator", () => {
    const noColonPerm = fc
      .tuple(validModuleName, validActionName)
      .map(([mod, action]) => `${mod}${action}`);

    fc.assert(
      fc.property(noColonPerm, (perm) => {
        // A string without a colon can only pass if it accidentally matches the pattern
        // (which requires a colon), so it should always be rejected
        expect(isValidPermission(perm)).toBe(false);
      }),
      { numRuns: 200 },
    );
  });

  it("rejects empty strings", () => {
    expect(isValidPermission("")).toBe(false);
  });
});

// ── Property 2: Wildcard permission grants access to all actions in the same module ─

describe("Feature: rbac-authorization, Property 2: Wildcard permission grants access to all actions in the same module", () => {
  /**
   * **Validates: Requirements 2.3, 4.1**
   */

  it("wildcard grants access to any action in the same module", () => {
    fc.assert(
      fc.property(validModuleName, validActionName, (mod, action) => {
        const granted = [`${mod}:*`];
        const required = `${mod}:${action}`;
        expect(hasPermission(granted, required)).toBe(true);
      }),
      { numRuns: 200 },
    );
  });
});

// ── Property 3: Exact match does not grant access to different permissions ─

describe("Feature: rbac-authorization, Property 3: Exact match does not grant access to different permissions", () => {
  /**
   * **Validates: Requirements 4.2**
   */

  it("holding permission p1 does not grant access to a different permission p2", () => {
    fc.assert(
      fc.property(
        validModuleName,
        validActionName,
        validModuleName,
        validActionName,
        (mod1, action1, mod2, action2) => {
          const p1 = `${mod1}:${action1}`;
          const p2 = `${mod2}:${action2}`;

          // Only test when the two permissions are actually distinct
          fc.pre(p1 !== p2);

          expect(hasPermission([p1], p2)).toBe(false);
        },
      ),
      { numRuns: 200 },
    );
  });
});

// ── Property 4: No matching permission means access denied ──────────

describe("Feature: rbac-authorization, Property 4: No matching permission means access denied", () => {
  /**
   * **Validates: Requirements 3.3, 5.4**
   */

  it("access is denied when granted set contains no exact or wildcard match", () => {
    fc.assert(
      fc.property(
        validModuleName,
        validActionName,
        validModuleName,
        fc.array(validActionName, { minLength: 0, maxLength: 5 }),
        (m1, a1, m2, actions) => {
          // Ensure the two modules are distinct so no wildcard or exact match is possible
          fc.pre(m1 !== m2);

          const required = `${m1}:${a1}`;

          // Build granted set entirely from a different module
          const granted = actions.map((a) => `${m2}:${a}`);

          expect(hasPermission(granted, required)).toBe(false);
        },
      ),
      { numRuns: 200 },
    );
  });

  it("access is denied when granted set includes wildcards from a different module", () => {
    fc.assert(
      fc.property(
        validModuleName,
        validActionName,
        validModuleName,
        (m1, a1, m2) => {
          // Ensure distinct modules
          fc.pre(m1 !== m2);

          const required = `${m1}:${a1}`;
          const granted = [`${m2}:*`];

          expect(hasPermission(granted, required)).toBe(false);
        },
      ),
      { numRuns: 200 },
    );
  });

  it("access is denied when granted set is empty", () => {
    fc.assert(
      fc.property(validModuleName, validActionName, (mod, action) => {
        const required = `${mod}:${action}`;
        expect(hasPermission([], required)).toBe(false);
      }),
      { numRuns: 200 },
    );
  });
});

// ── Property 5: Wildcard does not cross module boundaries ───────────

describe("Feature: rbac-authorization, Property 5: Wildcard does not cross module boundaries", () => {
  /**
   * **Validates: Requirements 4.1, 4.2**
   */

  it("wildcard for module m1 does not grant access to a different module m2", () => {
    fc.assert(
      fc.property(validModuleName, validModuleName, validActionName, (m1, m2, action) => {
        // Ensure the two modules are distinct
        fc.pre(m1 !== m2);

        const granted = [`${m1}:*`];
        const required = `${m2}:${action}`;
        expect(hasPermission(granted, required)).toBe(false);
      }),
      { numRuns: 200 },
    );
  });
});


// ── Unit Tests: RbacMiddleware ──────────────────────────────────────

import { Hono } from "hono";
import { vi } from "vitest";
import { RbacMiddleware, StaticPermissionResolver } from "./rbac.js";
import { AuthMiddleware } from "./auth.js";
import type { AuthUser } from "./auth.js";

const testUser: AuthUser = {
  id: "user-42",
  email: "bob@example.com",
  name: "Bob",
};

/**
 * Builds a Hono app with an optional auth-user setup middleware,
 * the RBAC middleware for the given permission, and a simple handler.
 */
function buildRbacApp(
  resolver: StaticPermissionResolver,
  permission: string,
  user?: AuthUser,
) {
  const app = new Hono();
  const rbac = new RbacMiddleware(resolver);

  // Simulate AuthMiddleware setting the user on context
  if (user) {
    app.use("/api/*", async (c, next) => {
      c.set("authUser", user);
      await next();
    });
  }

  app.use("/api/*", rbac.forPermission(permission));
  app.get("/api/resource", (c) => c.json({ ok: true }));

  return app;
}

describe("RbacMiddleware", () => {
  /**
   * **Validates: Requirements 5.2, 5.3, 5.4, 7.1, 7.2**
   */

  it("returns 401 when no AuthUser is on context", async () => {
    const resolver = new StaticPermissionResolver(new Map());
    const app = buildRbacApp(resolver, "tasks:read");

    const res = await app.request("/api/resource");

    expect(res.status).toBe(401);
    const body = await res.json();
    expect(body).toEqual({
      error: "UNAUTHORIZED",
      message: "Authentication required",
    });
  });

  it("returns 403 when user lacks the required permission", async () => {
    const resolver = new StaticPermissionResolver(
      new Map([["user-42", ["reports:read"]]]),
    );
    const app = buildRbacApp(resolver, "tasks:create", testUser);

    const res = await app.request("/api/resource");

    expect(res.status).toBe(403);
    const body = await res.json();
    expect(body).toEqual({
      error: "FORBIDDEN",
      message: "Insufficient permissions",
    });
  });

  it("calls next() when user has exact permission match", async () => {
    const resolver = new StaticPermissionResolver(
      new Map([["user-42", ["tasks:read"]]]),
    );
    const app = buildRbacApp(resolver, "tasks:read", testUser);

    const res = await app.request("/api/resource");

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toEqual({ ok: true });
  });

  it("calls next() when user has wildcard permission match", async () => {
    const resolver = new StaticPermissionResolver(
      new Map([["user-42", ["tasks:*"]]]),
    );
    const app = buildRbacApp(resolver, "tasks:create", testUser);

    const res = await app.request("/api/resource");

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toEqual({ ok: true });
  });

  it("calls resolver with the correct userId", async () => {
    const resolverSpy = vi.fn().mockResolvedValue(["tasks:read"]);
    const resolver: StaticPermissionResolver = {
      resolvePermissions: resolverSpy,
    } as unknown as StaticPermissionResolver;

    const app = buildRbacApp(resolver, "tasks:read", testUser);
    await app.request("/api/resource");

    expect(resolverSpy).toHaveBeenCalledOnce();
    expect(resolverSpy).toHaveBeenCalledWith("user-42");
  });

  it("returns 403 response body with correct shape", async () => {
    const resolver = new StaticPermissionResolver(
      new Map([["user-42", []]]),
    );
    const app = buildRbacApp(resolver, "tasks:delete", testUser);

    const res = await app.request("/api/resource");

    expect(res.status).toBe(403);
    const body = await res.json();
    expect(body).toHaveProperty("error", "FORBIDDEN");
    expect(body).toHaveProperty("message", "Insufficient permissions");
    expect(Object.keys(body)).toHaveLength(2);
  });
});
