import { testRoute } from "./testing-route.ts";
import { describe, expect, test } from "vitest";
import { relayInputs, type RunnerOrder } from "@relayrunner/runner-order";
import type { AccountUsage } from "@relayrunner/api-types";
import {
  billingRefused,
  budgetSpent,
  freeOnGitHub,
  noteRefusal,
  REFUSAL_TRIAL_MS,
  refusalGate,
} from "./github-refusals.ts";
import { FIRST_BACKOFF_MS, MAX_BACKOFF_MS } from "./backoff.ts";
import { type MachinePick, noRunnerReason, waitsForMachine } from "./routing.ts";

const MESSAGE =
  "The job was not started because recent account payments have failed or your spending limit needs to be increased. Please check the 'Billing & plans' section of your settings";

describe("billingRefused", () => {
  test("reads GitHub's refusal, and nothing else", () => {
    expect(billingRefused([MESSAGE])).toBe(true);
    expect(billingRefused(["Process completed with exit code 1."])).toBe(false);
    expect(billingRefused([])).toBe(false);
  });
});

describe("freeOnGitHub", () => {
  test("only a public repo's standard runners skip the billing pause", () => {
    expect(freeOnGitHub({ private: false, github: ["ubuntu-latest"] })).toBe(true);
    expect(freeOnGitHub({ private: false, github: ["windows-11-arm"] })).toBe(true);
    expect(freeOnGitHub({ private: false, github: ["macos-15"] })).toBe(true);
    expect(freeOnGitHub({ private: true, github: ["ubuntu-latest"] })).toBe(false);
    // Larger runners are billed in public repos too.
    expect(freeOnGitHub({ private: false, github: ["macos-15-xlarge"] })).toBe(false);
    expect(freeOnGitHub({ private: false, github: ["ubuntu-24-16core"] })).toBe(false);
    expect(freeOnGitHub({ private: false, github: [] })).toBe(false);
  });
});

describe("GitHub refusals", () => {
  const now = Date.UTC(2026, 11, 13, 17, 0);
  const month = Date.UTC(2026, 11, 1);

  test("one refusal skips GitHub until the first trial", () => {
    const state = noteRefusal(undefined, now - 5_000, now);
    expect(state).toMatchObject({ at: now, trialAt: null });
    expect(refusalGate(state, now + 60_000, month)).toEqual({
      at: now,
      retryAt: now + FIRST_BACKOFF_MS,
    });
    expect(refusalGate(state, now + FIRST_BACKOFF_MS, month)).toBe("trial");
  });

  test("more refusals from jobs before the skip change nothing", () => {
    const state = noteRefusal(undefined, now, now);
    expect(noteRefusal(state, now + 1_000, now + 2_000)).toBe(state);
  });

  test("a refused trial waits twice as long, up to the cap", () => {
    let state = noteRefusal(undefined, now, now);
    let at = now;
    for (let i = 0; i < 6; i++) {
      at = state.retryAt;
      state = { ...state, trialAt: at };
      state = noteRefusal(state, at + 5_000, at + 10_000);
    }
    expect(state.backoffMs).toBe(MAX_BACKOFF_MS);
    expect(state.trialAt).toBeNull();
    expect(state.retryAt).toBe(at + 10_000 + MAX_BACKOFF_MS);
  });

  test("a trial GitHub didn't refuse clears it; one still out keeps skipping", () => {
    const state = { ...noteRefusal(undefined, now, now), trialAt: now + 1_000 };
    const later = now + 1_000 + REFUSAL_TRIAL_MS;
    expect(refusalGate({ ...state, retryAt: now }, later, month)).toBe("forget");
    expect(refusalGate({ ...state, retryAt: now }, now + 2_000, month)).toEqual({
      at: now,
      retryAt: now + 1_000 + REFUSAL_TRIAL_MS,
    });
  });

  test("a new billing month starts clean", () => {
    const state = noteRefusal(undefined, now, now);
    expect(refusalGate(state, now + 60_000, Date.UTC(2027, 0, 1))).toBe("forget");
    expect(refusalGate(undefined, now, month)).toBe("ok");
  });
});

describe("decideRoute while GitHub refuses the account's jobs", () => {
  const job = {
    ...relayInputs({ machine: ["self-hosted"], github: ["ubuntu-latest"] }),
    private: true,
  };
  const refused = { at: 1, retryAt: 2 };
  const order: RunnerOrder = { steps: [{ key: "github" }, { key: "machine" }] };

  test("GitHub steps pass the job on", async () => {
    const decision = await testRoute(order, job, {
      githubRefused: refused,
      pickMachine: async () => "rr-1",
    });
    expect(decision).toMatchObject({
      runner: "rr-1",
      step: "machine",
      skipped: [{ key: "github", reason: "github_refused", githubRefused: refused }],
    });
  });

  test("with nowhere else to go, the job fails with why", async () => {
    const decision = await testRoute(order, job, { githubRefused: refused });
    expect(decision.runner).toBeNull();
    expect(noRunnerReason(job, decision.skipped)).toContain("GitHub is refusing");
  });
});

describe("a GitHub account past its minutes and budget", () => {
  const usage = (over: Partial<AccountUsage> = {}) =>
    ({
      accountLogin: "acme",
      status: "ok",
      quotaMinutes: 2000,
      usedMinutes: 2004,
      netAmount: 0,
      budget: { amountUsd: 0, preventFurtherUsage: true },
      ...over,
    }) as AccountUsage;
  const spent = budgetSpent(usage())!;

  test("is known only when both are used up and the budget stops more", () => {
    expect(spent).toEqual({ account: "acme", usedMinutes: 2004, quotaMinutes: 2000, budgetUsd: 0 });
    expect(budgetSpent(null)).toBeNull();
    expect(budgetSpent(usage({ usedMinutes: 1999 }))).toBeNull();
    expect(budgetSpent(usage({ budget: null }))).toBeNull();
    expect(budgetSpent(usage({ status: "not_available" }))).toBeNull();
    expect(budgetSpent(usage({ quotaMinutes: null }))).toBeNull();
    const alerts = { amountUsd: 0, preventFurtherUsage: false };
    expect(budgetSpent(usage({ budget: alerts }))).toBeNull();
    const budget = { amountUsd: 20, preventFurtherUsage: true };
    expect(budgetSpent(usage({ budget, netAmount: 12 }))).toBeNull();
    expect(budgetSpent(usage({ budget, netAmount: 20 }))).toMatchObject({ budgetUsd: 20 });
  });

  const job = {
    ...relayInputs({ machine: ["self-hosted"], github: ["ubuntu-latest"] }),
    private: true,
  };
  const walk = (pick: MachinePick, github: object = {}) =>
    testRoute({ steps: [{ key: "github", ...github }, { key: "machine" }] }, job, {
      githubBudget: spent,
      pickMachine: async () => pick,
      githubUsage: async () => usage(),
    });
  const skip = { key: "github", reason: "github_budget_spent", githubBudget: spent };

  test("passes its jobs to another runner that can take them", async () => {
    expect(await walk("rr-1")).toMatchObject({ runner: "rr-1", step: "machine", skipped: [skip] });
  });

  test("waits for a full machine rather than go to GitHub", async () => {
    const decision = await walk({
      reason: "machine_full",
      machineIds: ["mini"],
      full: [{ machine: "mini", running: 1, slots: 1 }],
    });
    expect(waitsForMachine(decision)).toBe(true);
    expect(noRunnerReason(job, decision.skipped)).toContain(
      "acme has used its 2,000 included minutes, and its $0 GitHub budget stops more",
    );
  });

  test("still goes to GitHub when no other runner can take the job", async () => {
    expect(await walk(null)).toMatchObject({
      runner: "ubuntu-latest",
      step: "github",
      skipped: [{ ...skip, lastResort: true }, { key: "machine" }],
    });
  });

  test("never goes past the workspace's own cap", async () => {
    const decision = await walk(null, { limit: { percent: 80 } });
    expect(decision.runner).toBeNull();
    expect(decision.skipped[0]).toMatchObject({ reason: "minutes_limit" });
  });
});
