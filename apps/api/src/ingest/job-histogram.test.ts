import { describe, expect, test } from "vitest";
import {
  addHistogram,
  histogramBucket,
  histogramOf,
  histogramPercentile,
  JOB_HISTOGRAM_EDGES,
} from "./job-histogram.ts";

describe("job histogram", () => {
  test("buckets grow about 10% at a time, with an edge at each threshold reports count", () => {
    expect(JOB_HISTOGRAM_EDGES).toHaveLength(118);
    for (const seconds of [1, 10, 30, 60, 120, 300, 600, 900, 1800, 3600, 7200, 86_400])
      expect(JOB_HISTOGRAM_EDGES).toContain(seconds * 1000);
    for (let i = 1; i < JOB_HISTOGRAM_EDGES.length; i += 1) {
      const growth = JOB_HISTOGRAM_EDGES[i]! / JOB_HISTOGRAM_EDGES[i - 1]!;
      expect(growth).toBeGreaterThan(1.09);
      expect(growth).toBeLessThan(1.11);
    }
  });

  test("puts each time in the bucket below its edge", () => {
    expect(histogramBucket(0)).toBe(0);
    expect(histogramBucket(999)).toBe(0);
    expect(histogramBucket(1_000)).toBe(1);
    const minute = JOB_HISTOGRAM_EDGES.indexOf(60_000);
    expect(histogramBucket(59_999)).toBe(minute);
    expect(histogramBucket(60_000)).toBe(minute + 1);
    expect(histogramBucket(10 * 86_400_000)).toBe(JOB_HISTOGRAM_EDGES.length);
  });

  test("adds up, and reads percentiles within about 5%", () => {
    // Run times spread from seconds to an hour.
    let seed = 7;
    const random = () => ((seed = (seed * 16_807) % 2_147_483_647) - 1) / 2_147_483_646;
    const times = Array.from({ length: 5_000 }, () => Math.round(2_000 * 1_800 ** random()));
    const histogram = addHistogram(
      histogramOf(times.slice(0, 2_000)),
      histogramOf(times.slice(2_000)),
    );
    expect(histogram).toEqual(histogramOf(times));
    const sorted = [...times].sort((a, b) => a - b);
    for (const p of [0.1, 0.5, 0.9, 0.99]) {
      const exact = sorted[Math.ceil(p * sorted.length) - 1]!;
      const read = histogramPercentile(histogram, p)!;
      expect(Math.abs(read - exact) / exact).toBeLessThan(0.055);
    }
    expect(histogramPercentile({}, 0.5)).toBeNull();
  });

  test("keeps only non-empty buckets, as JSON with ordered keys", () => {
    expect(JSON.stringify(histogramOf([70_000, 5_000, 70_500]))).toBe(
      JSON.stringify({ [histogramBucket(5_000)]: 1, [histogramBucket(70_000)]: 2 }),
    );
  });
});
