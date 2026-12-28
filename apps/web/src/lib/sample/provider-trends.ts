// A provider's percentile trends for the dev preview (lib/sample/answers.ts), like GET
// /api/providers/:provider/trends.
import { DAY_MS } from "../job-times";
import { startOfDay } from "../time-zone";
import { spread } from "./ledger.ts";
import type { Percentiles, ProviderTrends } from "../provider-trends.ts";
import type { ProviderRunner } from "../providers.ts";

/**
 * Made-up days for the sample runners, each around its own median from the page's table, with a slow
 * patch mid-range. Every runner waits and fails as much as the others, whoever the provider is.
 */
export function sampleProviderTrends(
  runners: ProviderRunner[],
  days: number,
  now = Date.now(),
): ProviderTrends {
  const bucketMs = days > 31 ? 7 * DAY_MS : DAY_MS;
  const count = Math.max(1, Math.ceil((days * DAY_MS) / bucketMs));
  const origin = startOfDay(now - (count - 1) * bucketMs);
  const percentiles = (base: number): Percentiles => ({
    p50: base,
    p75: base * 1.5,
    p90: base * 2.4,
    p95: base * 3.4,
    p99: base * 6,
  });
  const starts = Array.from({ length: count }, (_, i) => origin + i * bucketMs);
  // Quiet at weekends.
  const weights = starts.map((start) =>
    bucketMs === DAY_MS && new Date(start).getDay() % 6 === 0 ? 0.3 : 1,
  );
  return {
    bucketMs,
    runners: runners.slice(0, 6).map((runner, r) => ({
      ...runner,
      points: spread(runner.jobs, weights).map((jobs, i) => {
        // A busy stretch a third of the way in.
        const busy = Math.abs(i - Math.round(count / 3)) <= 1 ? 3 : 1;
        const wobble = 0.8 + 0.4 * Math.abs(Math.sin((i + 1) * (r + 2)));
        return {
          start: starts[i]!,
          jobs,
          runnerFailures: Math.round(jobs * (busy > 1 ? 0.02 : 0.002)),
          wait: jobs >= 3 ? percentiles(Math.round(4_000 * busy * wobble)) : null,
          run: jobs >= 3 ? percentiles(Math.round((runner.stat.medianMs ?? 0) * wobble)) : null,
        };
      }),
    })),
  };
}
