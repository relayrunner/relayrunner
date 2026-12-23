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
  reasons: reasons.map(([reason, count, at]) => ({ ...reason, count, latest: latest(at) })),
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

  test("leads with the most common reason, and the latest job of any reason", () => {
    expect(
      unroutableWarning(
        report(
          [routing("blacksmith", "minutes_limit"), 121, 5],
          [routing("machine", "machine_paused"), 12, 9],
        ),
      ),
    ).toEqual({
      failed: 133,
      reason: "over the minutes limit (Blacksmith)",
      latestAt: 9,
      fix: { label: "Check the limit", to: "/router" },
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

  test("words a setup problem mid-sentence", () => {
    const reason = (key: FailureReason) => unroutableWarning(report([key, 3, 5]))?.reason;
    expect(reason({ kind: "setup", provider: null, reason: "no_repo_access" })).toBe(
      "no access to the repo",
    );
    expect(reason({ kind: "setup", provider: null, reason: "install_suspended" })).toBe(
      "GitHub App install suspended",
    );
  });

  test("still warns when every job met an empty runner order", () => {
    expect(unroutableWarning({ ...report(), failed: 4 })).toMatchObject({
      failed: 4,
      reason: null,
      fix: { to: "/router" },
    });
  });
});
