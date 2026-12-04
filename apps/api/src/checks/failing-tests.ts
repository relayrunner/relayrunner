// Which tests failed in a job, from GitHub's annotations and the end of its log, and the pull
// request comment that lists them (src/checks/failing-tests-comment.ts posts and edits it). Pure,
// so it's tested without GitHub.

import type { Annotation } from "../github/actions-api.ts";
import { ANSI } from "../reports/job-failures.ts";

/** A failed test: its name as the runner printed it, and the job that ran it. */
export interface FailingTest {
  name: string;
  job: string;
  // The job's page on GitHub, where its log is.
  url: string;
}

// Tests one job lists at most: past this a run is broken in a way the log says better.
export const MAX_TESTS_PER_JOB = 20;
const MAX_NAME_CHARS = 200;

const TEST_FILE =
  /(^|\/)(tests?|__tests__|specs?)\/|[._-](test|spec)\.[cm]?[jt]sx?$|_test\.(go|py|rb|exs?)$|(^|\/)test_[^/]+\.py$|_spec\.rb$/;
const TIMESTAMP = /^\d{4}-\d\d-\d\dT[\d:.]+Z ?/;

const clean = (name: string) => {
  const trimmed = name.replace(/\s+/g, " ").trim();
  return trimmed.length > MAX_NAME_CHARS ? `${trimmed.slice(0, MAX_NAME_CHARS - 1)}…` : trimmed;
};

/**
 * A test's name from a failure annotation on a test file, such as Vitest's and Jest's GitHub
 * reporters write ("test/a.spec.ts > suite > case"), or null for an annotation about something
 * else (a lint problem, "Process completed with exit code 1").
 */
export function testFromAnnotation(annotation: Annotation): string | null {
  if (annotation.annotation_level !== "failure") return null;
  const path = annotation.path ?? "";
  if (!TEST_FILE.test(path)) return null;
  const title = annotation.title?.trim();
  if (title) return clean(title.includes(path) ? title : `${path} > ${title}`);
  return annotation.start_line ? `${path}:${annotation.start_line}` : path;
}

// One pattern per test runner's way of naming a failed test in its output. Each returns the name,
// given the file the runner last named (Jest names it on a line of its own).
const LOG_PATTERNS: { pattern: RegExp; name: (match: RegExpMatchArray, file: string) => string }[] =
  [
    // Vitest: " FAIL  test/a.spec.ts > suite > case", with an optional "|project| " first.
    {
      pattern: /^\s*FAIL\s+(?:\|[^|]+\|\s+)?(\S+\s+>\s+.+)$/,
      name: (m) => m[1]!,
    },
    // Jest: "  ● suite › case" under " FAIL  src/a.test.ts".
    {
      pattern: /^\s*● (.+ › .+)$/,
      name: (m, file) => (file ? `${file} › ${m[1]}` : m[1]!),
    },
    // pytest's short summary: "FAILED tests/test_a.py::test_case - AssertionError".
    { pattern: /^FAILED (\S+::\S+)/, name: (m) => m[1]! },
    // go test: "--- FAIL: TestCase (0.01s)".
    { pattern: /^\s*--- FAIL: (\S+)/, name: (m) => m[1]! },
    // cargo test: "test module::case ... FAILED".
    { pattern: /^test (\S+) \.\.\. FAILED$/, name: (m) => m[1]! },
    // RSpec's summary: "rspec ./spec/a_spec.rb:12 # Thing does it".
    { pattern: /^rspec (\S+) # (.+)$/, name: (m) => `${m[1]} # ${m[2]}` },
  ];
// Jest's file line: " FAIL  src/a.test.ts" or " FAIL src/a.test.ts (5 s)".
const JEST_FILE = /^\s*FAIL\s+(\S+\.[cm]?[jt]sx?)(?:\s+\(.*\))?$/;

/** The failed tests a job's log names, in the order it names them. */
export function testsFromLog(log: string): string[] {
  const names: string[] = [];
  let file = "";
  for (const raw of log.split(/\r?\n/)) {
    const line = raw
      .replace(TIMESTAMP, "")
      .replace(ANSI, "")
      .replace(/^##\[error\]/, "");
    const fileMatch = line.match(JEST_FILE);
    if (fileMatch) {
      file = fileMatch[1]!;
      continue;
    }
    for (const { pattern, name } of LOG_PATTERNS) {
      const match = line.match(pattern);
      if (match) {
        names.push(clean(name(match, file)));
        break;
      }
    }
  }
  return names;
}

/**
 * A failed job's tests: from its annotations when they name any, since a reporter wrote them on
 * purpose, else from its log. Each once, and at most MAX_TESTS_PER_JOB.
 */
export function failedTests(annotations: Annotation[], log: string | null): string[] {
  const fromAnnotations = annotations.flatMap((a) => testFromAnnotation(a) ?? []);
  const names = fromAnnotations.length ? fromAnnotations : log ? testsFromLog(log) : [];
  return [...new Set(names)].slice(0, MAX_TESTS_PER_JOB);
}

/** What one workflow's latest finished run on the pull request said. */
export interface WorkflowFailures {
  workflow: string;
  headSha: string;
  runId: number;
  runAttempt: number;
  failing: FailingTest[];
  // Tests that failed in an earlier run of this workflow and pass now.
  fixed: string[];
}

/**
 * A workflow's state after a newer run: its failing tests, and the ones fixed since the comment
 * started (an earlier failure that's gone, unless it failed again).
 */
export function nextWorkflowState(
  previous: Pick<WorkflowFailures, "failing" | "fixed"> | null,
  failing: FailingTest[],
): Pick<WorkflowFailures, "failing" | "fixed"> {
  const now = new Set(failing.map((test) => test.name));
  const gone = previous?.failing.map((test) => test.name).filter((name) => !now.has(name)) ?? [];
  const fixed = [...new Set([...(previous?.fixed ?? []), ...gone])].filter(
    (name) => !now.has(name),
  );
  return { failing, fixed };
}

/** Whether `run` came after `than`: a later run, or a later attempt of the same run. */
export function isNewerRun(
  run: { runId: number; runAttempt: number },
  than: { runId: number; runAttempt: number },
) {
  return run.runId > than.runId || (run.runId === than.runId && run.runAttempt > than.runAttempt);
}

// Marks the comment as ours, so it's found and edited instead of posted again.
export const COMMENT_MARKER = "<!-- relayrunner:failing-tests -->";
// Rows the comment lists at most, past which it says how many more.
export const MAX_ROWS = 25;

const short = (sha: string) => sha.slice(0, 7);
const code = (text: string) => `\`${text.replace(/`/g, "'").replace(/\|/g, "\\|")}\``;

/**
 * The comment's Markdown: the failing tests with a link to each job's log, then the ones fixed
 * since it was posted. Null when there's nothing to say yet (no failure was ever seen).
 */
export function failingTestsComment(workflows: WorkflowFailures[]): string | null {
  const failing = workflows.flatMap((w) => w.failing.map((test) => ({ ...test, sha: w.headSha })));
  const fixed = [...new Set(workflows.flatMap((w) => w.fixed))];
  if (!failing.length && !fixed.length) return null;
  // The newest run's commit is the pull request's head as far as finished runs know.
  const latest = workflows.reduce((a, b) => (isNewerRun(b, a) ? b : a));
  const head = latest.headSha;
  const lines = [COMMENT_MARKER];
  if (failing.length) {
    lines.push(
      `**${failing.length} failing ${failing.length === 1 ? "test" : "tests"}** as of ${short(head)}`,
      "",
      "| Test | Log |",
      "| --- | --- |",
      ...failing.slice(0, MAX_ROWS).map((test) => {
        const older = test.sha !== head ? ` (${short(test.sha)})` : "";
        return `| ${code(test.name)} | [${test.job.replace(/[|[\]]/g, " ")}](${test.url})${older} |`;
      }),
    );
    if (failing.length > MAX_ROWS) lines.push("", `And ${failing.length - MAX_ROWS} more.`);
  } else {
    lines.push(`**All tests pass** as of ${short(head)}.`);
  }
  if (fixed.length) {
    lines.push(
      "",
      `<details><summary>Fixed since the first failure (${fixed.length})</summary>`,
      "",
      ...fixed.slice(0, MAX_ROWS).map((name) => `- ~~${code(name)}~~`),
      ...(fixed.length > MAX_ROWS ? [`- And ${fixed.length - MAX_ROWS} more.`] : []),
      "",
      "</details>",
    );
  }
  lines.push(
    "",
    "<sub>This comment updates as runs finish. Turn it off with `comments: { failing-tests: false }` in relayrunner.yml.</sub>",
  );
  return lines.join("\n");
}
