import { describe, expect, test } from "vitest";
import { missingPermissions } from "./app-permissions.ts";

describe("missingPermissions", () => {
  test("lists a permission granted below the level a feature needs", () => {
    expect(
      missingPermissions({ accountType: "Organization", permissions: { pull_requests: "read" } }),
    ).toEqual([expect.objectContaining({ permission: "pull_requests", level: "write" })]);
    expect(missingPermissions({ accountType: "User", permissions: {} })).toHaveLength(1);
    expect(
      missingPermissions({ accountType: "User", permissions: { pull_requests: "write" } }),
    ).toEqual([]);
  });

  test("asks nothing while what was granted isn't known, or of an enterprise install", () => {
    expect(missingPermissions({ accountType: "Organization", permissions: null })).toEqual([]);
    expect(missingPermissions({ accountType: "Enterprise", permissions: {} })).toEqual([]);
  });
});
