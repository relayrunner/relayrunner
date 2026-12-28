import { describe, expect, test, vi } from "vitest";
import type { FailureReason, UnroutableReport } from "@relayrunner/api-types";

vi.mock("@/lib/api", () => ({ api: vi.fn(), onApiError: vi.fn() }));
vi.mock("@/lib/auth-client", () => ({ authDisabled: false }));

const { unroutableWarning } = await import("./unroutable.ts");

const latest = (at: number) => ({
  at,
  repository: "acme/app",
  runId: 1,
  runAttempt: 1,
  workflow: "CI",
  job: "test",
});
const report = (...reasons: [FailureReason, number, number][]): UnroutableReport => ({
  from: 0,
  to: 100,
  failed: reasons.reduce((n, [, count]) => n + count, 0),
  cause: reasons[0] ? { text: "Something broke", count: reasons[0][1] } : null,
  reasons: reasons.map(([reason, count, at]) => ({
    ...reason,
    count,
    cause: "Something broke",
    latest: latest(at),
  })),
});
const routing = (
  provider: string,
  reason: Extract<FailureReason, { kind: "routing" }>["reason"],
): FailureReason => ({
  kind: "routing",
  provider,
  reason,
});

describe("unroutableWarning", () => {
  test("stays quiet without a report and under 3 jobs", () => {
    expect(unroutableWarning(undefined)).toBeNull();
    expect(unroutableWarning(report([routing("github", "no_size"), 2, 5]))).toBeNull();
  });

  test("leads with the most common cause and the jobs it stopped, and counts the rest", () => {
    expect(
      unroutableWarning(
        report(
          [routing("blacksmith", "minutes_limit"), 1121, 5],
          [routing("machine", "machine_paused"), 12, 9],
        ),
      ),
    ).toEqual({
      title: "Something broke, so 1.1K jobs couldn't run",
      latestAt: 5,
      others: 12,
      fix: { label: "Change the limit", to: "/router" },
    });
  });

  test("links to the page that fixes the reason, or the Router when the fix is there", () => {
    const fix = (reason: FailureReason) => unroutableWarning(report([reason, 3, 5]))?.fix;
    expect(fix(routing("machine", "machine_paused"))).toMatchObject({ to: "/runners" });
    expect(fix(routing("depot", "provider_no_access"))).toMatchObject({ provider: "depot" });
    expect(fix(routing("github", "not_configured"))).toHaveProperty("href");
    expect(fix(routing("github", "turned_off"))).toMatchObject({ to: "/router" });
    expect(fix(routing("machine", "public_repo"))).toMatchObject({ to: "/router" });
  });

  test("only counts the jobs when no one cause leads", () => {
    const mixed = report([routing("github", "no_size"), 2, 5], [routing("depot", "no_size"), 2, 9]);
    expect(unroutableWarning({ ...mixed, cause: null })).toEqual({
      title: "4 jobs couldn't run",
      latestAt: 9,
      others: 0,
      fix: { label: "See every reason", to: "/router" },
    });
  });

  test("points at the runner order when every job met an empty one", () => {
    expect(unroutableWarning({ ...report(), failed: 4 })).toEqual({
      title: "4 jobs couldn't run",
      latestAt: null,
      others: 0,
      fix: { label: "Check the runner order", to: "/router" },
    });
  });
});
