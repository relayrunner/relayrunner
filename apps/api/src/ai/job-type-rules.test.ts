import { describe, expect, test } from "vitest";
import { nameType } from "./job-type-rules.ts";

describe("nameType", () => {
  test.each([
    ["Lint & format", "lint"],
    ["ʦ TypeScript", "lint"],
    ["ubuntu (python 3.11) / mypy", "lint"],
    ["ensure 'cargo fmt' has been run", "lint"],
    ["Secret scan", "lint"],
    ["Vite tests", "test"],
    ["worker and package tests", "test"],
    ["rls-test", "test"],
    ["e2e shard 3/6", "e2e"],
    // Browser tests are end-to-end, even when the name also says test.
    ["test: e2e, node-22", "e2e"],
    ["chrome-headless (1-2)", "e2e"],
    ["bake", "build"],
    ["Staging Docker validation", "build"],
    ["x86_64-unknown-linux-gnu", "build"],
    // Deploying includes the build.
    ["Build and deploy", "deploy"],
    ["publish packages/core to npm", "deploy"],
    ["Release APK", "deploy"],
    ["Dependabot", "other"],
    ["notify-result", "other"],
    ["Changed paths", "other"],
    ["visual-evidence-report", "other"],
    // A named kind of work beats housekeeping words.
    ["Mocha selection notify", "test"],
    // A reusable workflow's job goes by its own part.
    ["ci / tests", "test"],
    ["build-guard / scope", null],
    // Two kinds of work: the model decides.
    ["Typecheck + tests + build", null],
    ["lint + vitest", null],
    ["docker image test", null],
    // Names that say nothing.
    ["pullfrog", null],
    ["Checks", null],
    ["${{ matrix.suite }} on ${{ matrix.os }}", null],
  ])("%s", (name, type) => {
    expect(nameType(name)).toBe(type);
  });
});
