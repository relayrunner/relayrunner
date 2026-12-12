import { describe, expect, test } from "vitest";
import { formatBilledSeconds, formatMicros, formatSignedMicros } from "./balance";

describe("formatMicros", () => {
  test("shows whole cents with two decimals", () => {
    expect(formatMicros(25_000_000)).toBe("$25.00");
    expect(formatMicros(1_500_000)).toBe("$1.50");
    expect(formatMicros(0)).toBe("$0.00");
    expect(formatMicros(1_234_000_000)).toBe("$1,234.00");
  });

  test("shows a sub-cent charge as it is instead of rounding it away", () => {
    expect(formatMicros(5_400)).toBe("$0.0054");
    expect(formatMicros(21)).toBe("$0.000021");
    expect(formatMicros(74_994_600)).toBe("$74.9946");
  });

  test("shows a balance below zero with its sign", () => {
    expect(formatMicros(-12_345)).toBe("-$0.012345");
    expect(formatMicros(-2_000_000)).toBe("-$2.00");
  });
});

describe("formatSignedMicros", () => {
  test("marks a top-up with a plus and a charge with a minus", () => {
    expect(formatSignedMicros(25_000_000)).toBe("+$25.00");
    expect(formatSignedMicros(-1_500_000)).toBe("-$1.50");
  });

  test("keeps a sub-cent charge exact", () => {
    expect(formatSignedMicros(-3_600)).toBe("-$0.0036");
    expect(formatSignedMicros(-21)).toBe("-$0.000021");
  });

  test("shows a free charge without a sign", () => {
    expect(formatSignedMicros(0)).toBe("$0.00");
  });
});

describe("formatBilledSeconds", () => {
  test("reads seconds, minutes and hours", () => {
    expect(formatBilledSeconds(0)).toBe("0s");
    expect(formatBilledSeconds(45)).toBe("45s");
    expect(formatBilledSeconds(125)).toBe("2m 5s");
    expect(formatBilledSeconds(3780)).toBe("1h 3m");
  });
});
