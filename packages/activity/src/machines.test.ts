import { describe, expect, test } from "vitest";
import { fullText, minutesText, notSharedText } from "./machines.ts";

describe("notSharedText", () => {
  test("names the owner", () => {
    expect(notSharedText([{ machine: "atticus-mbp", owner: "Atticus" }])).toBe(
      "atticus-mbp only runs Atticus's jobs",
    );
    expect(notSharedText([{ machine: "old-mini", owner: null }])).toBe(
      "old-mini only runs its owner's jobs",
    );
  });

  test("lists up to three, then counts", () => {
    const three = ["a", "b", "c"].map((machine) => ({ machine, owner: null }));
    expect(notSharedText(three)).toBe("a, b and c only run their owners' jobs");
    expect(notSharedText(three, true)).toBe("3 machines only run their owners' jobs");
    expect(notSharedText([...three, { machine: "d", owner: null }])).toBe(
      "4 machines only run their owners' jobs",
    );
  });
});

describe("fullText", () => {
  test("names one machine, or each one's slots", () => {
    expect(fullText([{ machine: "atticus-mbp", running: 2, slots: 2 }])).toBe(
      "atticus-mbp is full (2 of 2 running)",
    );
    const two = [
      { machine: "a", running: 2, slots: 2 },
      { machine: "b", running: 1, slots: 1 },
    ];
    expect(fullText(two)).toBe("every machine that fits is full (a 2 of 2, b 1 of 1 running)");
    expect(fullText(two, true)).toBe("2 machines are full");
  });
});

describe("minutesText", () => {
  const minutes = {
    account: "acme",
    usedMinutes: 1640,
    quotaMinutes: 2000,
    percent: 80,
    burnRatePerHour: 120,
  };

  test("says how far past the limit", () => {
    expect(minutesText("minutes_limit", minutes)).toBe(
      "acme has used 1,640 of its 2,000 included minutes (82%), past the 80% limit",
    );
    expect(minutesText("minutes_runway", minutes, "blacksmith")).toBe(
      "acme has used 1,640 of its 2,000 free Blacksmith minutes (82%), and at 120 minutes an hour it could run out before Blacksmith's usage catches up",
    );
  });
});
