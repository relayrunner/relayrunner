import { describe, expect, test } from "vitest";
import {
  COMMENT_MARKER,
  failedTests,
  failingTestsComment,
  nextWorkflowState,
  testFromAnnotation,
  testsFromLog,
  type WorkflowFailures,
} from "./failing-tests.ts";

describe("testFromAnnotation", () => {
  test("takes a test reporter's title on a test file", () => {
    expect(
      testFromAnnotation({
        annotation_level: "failure",
        path: "test/ban.spec.ts",
        title: "test/ban.spec.ts > gate > refuses a guest",
        message: "AssertionError",
      }),
    ).toBe("test/ban.spec.ts > gate > refuses a guest");
    expect(
      testFromAnnotation({
        annotation_level: "failure",
        path: "src/a.test.ts",
        title: "a › works",
      }),
    ).toBe("src/a.test.ts > a › works");
  });

  test("ignores annotations that aren't about a test", () => {
    expect(
      testFromAnnotation({
        annotation_level: "failure",
        path: ".github",
        message: "Process completed with exit code 1.",
      }),
    ).toBeNull();
    expect(
      testFromAnnotation({
        annotation_level: "failure",
        path: "src/a.ts",
        title: "no-unused-vars",
      }),
    ).toBeNull();
    expect(
      testFromAnnotation({ annotation_level: "warning", path: "src/a.test.ts", title: "slow" }),
    ).toBeNull();
  });
});

describe("testsFromLog", () => {
  test("reads each runner's way of naming a failed test", () => {
    const log = [
      "2026-12-04T10:00:00.0000000Z  FAIL  |unit| test/a.spec.ts > suite > case one",
      "\u001b[31m FAIL \u001b[39m src/b.test.ts (2.1 s)",
      "  ● Thing › does it",
      "FAILED tests/test_c.py::test_case - AssertionError: 1 != 2",
      "--- FAIL: TestRoute (0.02s)",
      "test router::picks_first ... FAILED",
      "rspec ./spec/d_spec.rb:12 # Thing does it",
      "test router::passes ... ok",
      "  ✓ passes",
    ].join("\n");
    expect(testsFromLog(log)).toEqual([
      "test/a.spec.ts > suite > case one",
      "src/b.test.ts › Thing › does it",
      "tests/test_c.py::test_case",
      "TestRoute",
      "router::picks_first",
      "./spec/d_spec.rb:12 # Thing does it",
    ]);
  });
});

describe("failedTests", () => {
  test("prefers annotations, falls back to the log, and lists each once", () => {
    const annotation = {
      annotation_level: "failure",
      path: "test/a.spec.ts",
      title: "test/a.spec.ts > x",
    };
    expect(failedTests([annotation, annotation], "--- FAIL: TestOther (0s)")).toEqual([
      "test/a.spec.ts > x",
    ]);
    expect(failedTests([], "--- FAIL: TestOther (0s)\n--- FAIL: TestOther (0s)")).toEqual([
      "TestOther",
    ]);
    expect(failedTests([], null)).toEqual([]);
  });
});

const test1 = {
  name: "a > one",
  job: "Unit",
  url: "https://github.com/acme/app/actions/runs/1/job/10",
};
const test2 = {
  name: "a > two",
  job: "Unit",
  url: "https://github.com/acme/app/actions/runs/1/job/10",
};

describe("nextWorkflowState", () => {
  test("moves tests that stopped failing to fixed, and back if they fail again", () => {
    const first = nextWorkflowState(null, [test1, test2]);
    expect(first).toEqual({ failing: [test1, test2], fixed: [] });
    const second = nextWorkflowState(first, [test2]);
    expect(second.fixed).toEqual(["a > one"]);
    const third = nextWorkflowState(second, [test1]);
    expect(third.fixed).toEqual(["a > two"]);
  });
});

function workflow(overrides: Partial<WorkflowFailures>): WorkflowFailures {
  return {
    workflow: "1",
    headSha: "aaaaaaa1111",
    runId: 1,
    runAttempt: 1,
    failing: [],
    fixed: [],
    ...overrides,
  };
}

describe("failingTestsComment", () => {
  test("lists failing tests with their logs and notes ones from an older commit", () => {
    const body = failingTestsComment([
      workflow({ failing: [test1] }),
      workflow({ workflow: "2", headSha: "bbbbbbb2222", runId: 2, failing: [test2] }),
    ])!;
    expect(body.startsWith(COMMENT_MARKER)).toBe(true);
    expect(body).toContain("**2 failing tests** as of bbbbbbb");
    expect(body).toContain(`| \`a > one\` | [Unit](${test1.url}) (aaaaaaa) |`);
    expect(body).toContain(`| \`a > two\` | [Unit](${test2.url}) |`);
  });

  test("says when everything passes and strikes through what was fixed", () => {
    const body = failingTestsComment([workflow({ fixed: ["a > one"] })])!;
    expect(body).toContain("**All tests pass** as of aaaaaaa.");
    expect(body).toContain("- ~~`a > one`~~");
  });

  test("has nothing to say before anything failed", () => {
    expect(failingTestsComment([workflow({})])).toBeNull();
  });
});
