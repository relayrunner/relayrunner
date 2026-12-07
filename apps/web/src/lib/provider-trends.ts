// A provider page's charts (GET /api/providers/:provider/trends): for its busiest runner types, how
// long jobs waited and ran at P50 to P99, and how many the runner gave up on, a day at a time.
import { api } from "@/lib/api";
import { reportQuery, resolveRange, type TimeRange } from "@/lib/time-range";
import { startOfDay } from "@/lib/time-zone";
import {
  type Percentile,
  type Percentiles,
  PERCENTILES,
  type ProviderTrends,
  type TrendPoint,
  type TrendRunner,
} from "@relayrunner/api-types";
export type { Percentile, Percentiles, ProviderTrends, TrendPoint, TrendRunner };
export const PERCENTILE_OPTIONS = PERCENTILES.map((p) => ({ value: p, label: `P${p}` }));

export const TREND_METRICS = [
  { value: "wait", label: "Queue wait" },
  { value: "run", label: "Job time" },
  { value: "failures", label: "Runner failures" },
] as const;
export type TrendMetric = (typeof TREND_METRICS)[number]["value"];

/** A day at a time from the reader's midnight (a week past a month), even for a rolling range. */
export function getProviderTrends(provider: string, range: TimeRange) {
  const origin = String(startOfDay(resolveRange(range).from));
  return api<ProviderTrends>(
    `/providers/${encodeURIComponent(provider)}/trends?${reportQuery(range, { origin })}`,
  );
}
