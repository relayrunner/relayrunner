import { describe, expect, test } from "vitest";
import { FIRST_BACKOFF_MS, MAX_BACKOFF_MS, TRIAL_TIMEOUT_MS } from "./backoff.ts";
import {
  missed,
  missGate,
  pickupEnds,
  stillMissing,
  takeoverMessage,
} from "./provider-takeover.ts";

describe("provider misses per repo", () => {
  test("the first miss skips the provider for the repo, and a missed trial backs off further", () => {
    const first = missed(undefined, 0, false, 0);
    expect(first).toEqual({
      missedAt: 0,
      since: 0,
      slow: false,
      retryAt: FIRST_BACKOFF_MS,
      backoffMs: FIRST_BACKOFF_MS,
      trialAt: null,
    });
    expect(missGate(first, 1)).toEqual({ cause: "missed", retryAt: FIRST_BACKOFF_MS });
    const again = missed(first, 100, false, 100);
    expect(again.backoffMs).toBe(FIRST_BACKOFF_MS * 2);
    expect(again.retryAt).toBe(100 + FIRST_BACKOFF_MS * 2);
    let state = again;
    for (let i = 0; i < 10; i++) state = missed(state, 0, false, 0);
    expect(state.backoffMs).toBe(MAX_BACKOFF_MS);
  });

  test("a slow miss is ended only by a job that queued since", () => {
    const slow = missed(undefined, 100, true, 100);
    expect(missGate(slow, 101)).toMatchObject({ cause: "slow" });
    expect(pickupEnds(slow, 99)).toBe(false);
    expect(pickupEnds(slow, 100)).toBe(true);
    expect(pickupEnds(missed(undefined, 100, false, 100), 99)).toBe(true);
  });

  test("jobs of one backlog that miss together count as one slow miss", () => {
    const slow = missed(undefined, 100, true, 50);
    expect(missed(slow, 110, true, 60)).toBe(slow);
    // One sent there since is a new miss, so the skip gets longer.
    expect(missed(slow, 300, true, 200).backoffMs).toBe(FIRST_BACKOFF_MS * 2);
    expect(missed(slow, 300, false, 60).slow).toBe(false);
  });

  test("a provider is still missing until it runs a job of the repo again", () => {
    expect(stillMissing(undefined, undefined, 0)).toBe(false);
    const first = missed(undefined, 100, true, 50);
    // It ran jobs before the miss, and none since.
    expect(stillMissing(first, 20, 200)).toBe(true);
    // From the backlog that missed.
    expect(stillMissing(first, 20, 60)).toBe(false);
    // It started a job of the backlog since, so it's working.
    expect(stillMissing(first, 150, 200)).toBe(false);
    // Two trial jobs queued together: the first one's miss doesn't give the other the long wait.
    const second = missed(first, 300, true, 200);
    expect(stillMissing(second, 20, 201)).toBe(true);
    // Kept before `since` was.
    expect(stillMissing({ ...first, since: undefined }, 20, 200)).toBe(true);
  });

  test("once the wait is over one job goes as the trial, then the rest wait for it", () => {
    expect(missGate(undefined, 0)).toBe("ok");
    const state = missed(undefined, 0, false, 0);
    expect(missGate(state, state.retryAt)).toBe("trial");
    const out = { ...state, trialAt: state.retryAt };
    expect(missGate(out, state.retryAt + 1)).toMatchObject({ cause: "missed" });
    // A trial that never got an answer lets another through.
    expect(missGate(out, state.retryAt + TRIAL_TIMEOUT_MS)).toBe("trial");
  });

  test("the ended job names the provider and what to check", () => {
    expect(takeoverMessage("groundbox", "unseen", true)).toMatch(
      /^Groundbox didn't pick up this job within a minute.*Groundbox's GitHub App may not have access to this repository/,
    );
  });

  test("a job RelayRunner can't re-run says how to re-run it", () => {
    expect(takeoverMessage("groundbox", "slow", true)).toMatch(/is re-running the relay/);
    expect(takeoverMessage("groundbox", "slow", false)).toMatch(/Use "Re-run all jobs"/);
  });
});
