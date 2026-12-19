import { describe, expect, test } from "vitest";
import {
  blacksmithIncludedMinutes,
  githubIncludedMinutes,
  includedLedger,
} from "./included-minutes.ts";

const DEC = Date.UTC(2026, 11, 10);
const JAN = Date.UTC(2027, 0, 2);

describe("includedLedger", () => {
  test("covers jobs until the month's minutes run out, then starts again next month", () => {
    const share = includedLedger({ github: 2000 });
    expect(share("github", DEC, 1500)).toBe(1);
    // 500 of these 1,000 minutes are left.
    expect(share("github", DEC + 1, 1000)).toBe(0.5);
    expect(share("github", DEC + 2, 100)).toBe(0);
    expect(share("github", JAN, 100)).toBe(1);
  });

  test("covers nothing for a provider without included minutes", () => {
    const share = includedLedger({ github: 2000 });
    expect(share("depot", DEC, 10)).toBe(0);
    expect(share("blacksmith", DEC, 10)).toBe(0);
  });

  test("counts each provider's minutes on their own", () => {
    const share = includedLedger({ github: 100, blacksmith: 100 });
    expect(share("github", DEC, 100)).toBe(1);
    expect(share("blacksmith", DEC, 100)).toBe(1);
    expect(share("github", DEC, 1)).toBe(0);
  });
});

test("GitHub counts its minutes in Linux 2-core minutes, on standard runners only", () => {
  expect(githubIncludedMinutes(0.06, true)).toBeCloseTo(10);
  expect(githubIncludedMinutes(0.06, false)).toBe(0);
});

test("Blacksmith counts its minutes in 2-vCPU minutes", () => {
  expect(blacksmithIncludedMinutes(10, 4)).toBe(20);
  expect(blacksmithIncludedMinutes(10, 2)).toBe(10);
  expect(blacksmithIncludedMinutes(10, undefined)).toBe(10);
});
