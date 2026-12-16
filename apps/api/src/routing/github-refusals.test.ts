import { describe, expect, test } from "vitest";
import { relayInputs, type RunnerOrder } from "@relayrunner/runner-order";
import {
  billingRefused,
  freeOnGitHub,
  noteRefusal,
  REFUSAL_TRIAL_MS,
  refusalGate,
  refusedOrder,
} from "./github-refusals.ts";
import { FIRST_BACKOFF_MS, MAX_BACKOFF_MS } from "./provider-health.ts";
import { decideRoute, noRunnerReason } from "./routing.ts";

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
    const decision = await decideRoute(refusedOrder(order, refused), job, async () => "rr-1");
    expect(decision).toMatchObject({
      runner: "rr-1",
      step: "machine",
      skipped: [{ key: "github", reason: "github_refused", githubRefused: refused }],
    });
  });

  test("with nowhere else to go, the job fails with why", async () => {
    const decision = await decideRoute(refusedOrder(order, refused), job, async () => null);
    expect(decision.runner).toBeNull();
    expect(noRunnerReason(job, decision.skipped)).toContain("GitHub is refusing");
  });
});
