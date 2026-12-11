import { describe, expect, test } from "vitest";
import { builtInType, jobTypeNameSchema } from "./job-type-names.ts";
import { settingLookup } from "./job-type-settings.ts";

const row = (source: string, job: string, type: string, workflow = "*") => ({
  repositoryId: 1,
  source,
  workflow,
  job,
  type,
});

describe("jobTypeNameSchema", () => {
  test.each([
    ["Deploy", "deploy"],
    ["tests", "test"],
    ["End-to-end", "e2e"],
    ["  plan  ", "plan"],
    ["Data  migrations", "Data migrations"],
  ])("%s", (raw, name) => expect(jobTypeNameSchema.parse(raw)).toBe(name));

  test("custom types count as other where a built-in type is needed", () => {
    expect(builtInType("plan")).toBe("other");
    expect(builtInType("lint")).toBe("lint");
    expect(builtInType(null)).toBeNull();
  });
});

describe("settingLookup", () => {
  test("the repo file wins over the dashboard", () => {
    const lookup = settingLookup([
      row("dashboard", "plan", "other", "Infra"),
      row("repo", "plan", "plan"),
    ]);
    expect(lookup(1, "Infra", "plan")).toEqual({ type: "plan", by: "repo" });
  });

  test("a dashboard pick holds for its own workflow", () => {
    const lookup = settingLookup([row("dashboard", "check", "lint", "CI")]);
    expect(lookup(1, "CI", "check")).toEqual({ type: "lint", by: "dashboard" });
    expect(lookup(1, "Nightly", "check")).toBeNull();
    expect(lookup(2, "CI", "check")).toBeNull();
  });

  test("matches names without case, and the longest pattern first", () => {
    const lookup = settingLookup([
      row("repo", "deploy-*", "deploy"),
      row("repo", "deploy-docs-*", "docs"),
      row("repo", "Smoke", "e2e"),
    ]);
    expect(lookup(1, "CI", "deploy-docs-preview")).toEqual({ type: "docs", by: "repo" });
    expect(lookup(1, "CI", "Deploy-api")).toEqual({ type: "deploy", by: "repo" });
    expect(lookup(1, "CI", "smoke")).toEqual({ type: "e2e", by: "repo" });
    expect(lookup(1, "CI", "deploy")).toBeNull();
  });

  test("an exact name beats a pattern, and regex characters are plain text", () => {
    const lookup = settingLookup([row("repo", "*", "other"), row("repo", "a.b (x)", "test")]);
    expect(lookup(1, "CI", "a.b (x)")).toEqual({ type: "test", by: "repo" });
    expect(lookup(1, "CI", "anything")).toEqual({ type: "other", by: "repo" });
  });
});
