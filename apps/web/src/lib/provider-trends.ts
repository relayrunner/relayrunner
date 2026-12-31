// A provider page's charts (GET /api/providers/:provider/trends): for its busiest runner types, how
// long jobs waited and ran at P50 to P99, and how many the runner gave up on, a day at a time.
import { api } from "@/lib/api";
import { reportQuery, resolveRange, type TimeRange } from "@/lib/time-range";
import { startOfDay } from "@/lib/time-zone";
import type { Percentiles, ProviderTrends } from "@relayrunner/api-types";
export type { Percentiles, ProviderTrends };
/** The numbers a provider page charts, the first one by default. */
export const USAGE_METRICS = ["minutes", "jobs", "run", "wait", "failures"] as const;
export type UsageMetric = (typeof USAGE_METRICS)[number];

/** A day at a time from the reader's midnight (a week past a month), even for a rolling range. */
export function getProviderTrends(provider: string, range: TimeRange) {
  const origin = String(startOfDay(resolveRange(range).from));
  return api<ProviderTrends>(
    `/providers/${encodeURIComponent(provider)}/trends?${reportQuery(range, { origin })}`,
  );
}
