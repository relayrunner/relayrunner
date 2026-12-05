import { describe, expect, test } from "vitest";
import { missingPermissions } from "./app-permissions.ts";

describe("missingPermissions", () => {
  test("lists a permission granted below the level a feature needs", () => {
    expect(missingPermissions({ permissions: { pull_requests: "read" } })).toEqual([
      expect.objectContaining({ permission: "pull_requests", level: "write" }),
    ]);
    expect(missingPermissions({ permissions: {} })).toHaveLength(1);
    expect(missingPermissions({ permissions: { pull_requests: "write" } })).toEqual([]);
  });

  test("asks nothing while what was granted isn't known", () => {
    expect(missingPermissions({ permissions: null })).toEqual([]);
  });
});
