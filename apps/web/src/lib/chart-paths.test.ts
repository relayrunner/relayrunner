import { expect, test } from "vitest";
import { linePaths, monotone, sampleAxis } from "./chart-paths.ts";

const x = (index: number) => index * 3;
const y = (value: number) => 10 - value;

test("a line breaks at missing samples and keeps isolated values, including zero", () => {
  expect(linePaths([null, 0, null, 2, 3, null, null, 6], x, y)).toEqual({
    line: "M3,10M9,8L12,7M21,4",
    gaps: "M3,10L9,8M12,7L21,4",
    dots: [
      { cx: 3, cy: 10 },
      { cx: 21, cy: 4 },
    ],
  });
  expect(linePaths([null, null], x, y)).toEqual({ line: "", gaps: "", dots: [] });
});

test("an area's two ends meet the same samples when walking its lower edge backwards", () => {
  // At a peak both control points are level with it, so the curve can't overshoot it.
  expect(monotone(x, [0, 6, 2])).toBe("0,0C1,3 2,6 3,6C4,6 5,4 6,2");
  expect(monotone((i) => x(2 - i), [2, 6, 0])).toBe("6,2C5,4 4,6 3,6C2,6 1,3 0,0");
});

test("a level run stays flat and a range of only two samples joins them directly", () => {
  expect(monotone(x, [0, 0, 6, 6])).toBe("0,0C1,0 2,0 3,0C4,0 5,6 6,6C7,6 8,6 9,6");
  expect(monotone(x, [0, 6])).toBe("0,0L3,6");
});

test("the cursor follows each bar and line point at fractional widths, including both edges", () => {
  for (const bars of [false, true]) {
    for (const length of [1, 2, 31]) {
      const { x, indexAt } = sampleAxis(40, 270, length, bars);
      expect(indexAt(39)).toBeNull();
      expect(indexAt(40)).toBe(0);
      expect(indexAt(270)).toBe(length - 1);
      expect(indexAt(271)).toBeNull();
      for (let i = 0; i < length; i++) expect(indexAt(x(i))).toBe(i);
    }
  }
});
