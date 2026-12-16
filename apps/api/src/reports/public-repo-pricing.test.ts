import { BASE_BOOK, providerOfEnvironment } from "@relayrunner/providers";
import { describe, expect, test } from "vitest";
import { environmentFor } from "./environments.ts";
import { jobPerMinute, minuteRate } from "./provider-report.ts";
import { classRate, freeInPublicRepos, rateFor } from "./runner-rates.ts";

// GitHub only gives its standard runners away in public repos:
// https://docs.github.com/en/billing/concepts/product-billing/github-actions
const AT = Date.parse("2026-12-15T12:00:00Z");
const HOSTED = "GitHub Actions";

describe("public repo pricing", () => {
  test.each([
    [["ubuntu-latest"], true],
    [["ubuntu-24.04-arm"], true],
    [["windows-latest"], true],
    [["macos-15"], true],
    [["macos-latest-xlarge"], false],
    [["ubuntu-24.04-16core"], false],
    [["ubuntu-custom-image"], false],
  ])("%j free in public repos: %s", (labels, free) => {
    expect(freeInPublicRepos(labels, HOSTED)).toBe(free);
    expect(minuteRate(BASE_BOOK, labels, HOSTED, false, AT) === 0).toBe(free);
  });

  test("a larger runner pays its own rate in any repo", () => {
    const rate = BASE_BOOK.usd("github", "linux-16-core", AT)!;
    for (const isPrivate of [true, false, null])
      expect(minuteRate(BASE_BOOK, ["ubuntu-24.04-16core"], HOSTED, isPrivate, AT)).toBe(rate);
    const env = environmentFor(["ubuntu-24.04-16core"], HOSTED, null);
    const provider = providerOfEnvironment(env.key);
    expect(jobPerMinute(BASE_BOOK, provider, env, ["ubuntu-24.04-16core"], HOSTED, AT, true)).toBe(
      rate,
    );
  });

  test("a label nothing prices pays the ubuntu-latest floor, public or not", () => {
    const floor = classRate(BASE_BOOK, "linux-2-core", AT);
    expect(rateFor(BASE_BOOK, "other", false, AT)).toBe(floor);
    expect(rateFor(BASE_BOOK, "linux-2-core", false, AT)).toBe(0);
  });
});
