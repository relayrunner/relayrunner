import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { withTimeLimit } from "./time-limit.ts";

describe("withTimeLimit", () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  test("says what was late, and aborts the work without a reason of its own", async () => {
    let signal!: AbortSignal;
    // Like fetch, which rejects with the signal's reason.
    const late = withTimeLimit(2_000, "the batch", (given) => {
      signal = given;
      return new Promise((_, reject) =>
        given.addEventListener("abort", () => reject(given.reason)),
      );
    });
    const rejected = expect(late).rejects.toThrow("the batch didn't answer within 2s");
    await vi.advanceTimersByTimeAsync(2_000);
    await rejected;
    // workerd reports any other reason as an uncaught error when the request has a body.
    expect(signal.reason).toMatchObject({ name: "AbortError" });
  });

  test("gives the work's answer and clears the timer", async () => {
    let signal!: AbortSignal;
    const answer = await withTimeLimit(2_000, "the batch", async (given) => {
      signal = given;
      return "done";
    });
    expect(answer).toBe("done");
    expect(vi.getTimerCount()).toBe(0);
    expect(signal.aborted).toBe(false);
  });
});
