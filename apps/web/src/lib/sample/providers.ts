// Provider reports for the dev preview (lib/sample/answers.ts), like GET /api/providers and
// /api/providers/:provider.
import { BASE_BOOK, PRICES_CHECKED, type ProviderId, ratePrices } from "@relayrunner/providers";
import { DAY_MS, type Stat } from "../job-times";
import {
  type ChartPer,
  type ProviderCounts,
  type ProviderReport,
  type ProviderRunner,
  type ProvidersOverview,
  barStart,
} from "../providers.ts";
import { sampleEnvironment, sampleStat } from "./job-times.ts";
import {
  FAILED,
  groupLanes,
  hostedSeconds,
  type Lane,
  sampleLanes,
  spread,
  sum,
  tally,
  workflowOf,
} from "./ledger.ts";

const HOUR_MS = 3_600_000;

const cents = (usd: number) => Math.round(usd * 1000) / 1000;

// A provider's runner types and the sample's jobs (ledger.ts) on each.
function sampleRunners(lanes: Lane[]): ProviderRunner[] {
  return groupLanes(lanes, (lane) => lane.runner.key).map(([, rows]) => {
    const { runner } = rows[0]!;
    const { runs, minutes, cost } = tally(rows);
    return {
      ...sampleEnvironment(runner),
      jobs: runs,
      failures: Math.round(runs * FAILED),
      billedMinutes: minutes,
      waits: runs,
      quickStarts: Math.round(runs * 0.95),
      runnerFailures: Math.round(runs * 0.002),
      perMinute: runner.perMinute,
      cost: cents(cost),
      unpricedJobs: 0,
      // Every provider waits, starts and fails alike, and is as fast as another of its size.
      stat: sampleStat(hostedSeconds(runner), runs),
    };
  });
}

function sampleTotals(list: ProviderRunner[]): ProviderCounts & { stat: Stat } {
  const jobs = sum(list, (r) => r.jobs);
  return {
    jobs,
    failures: sum(list, (r) => r.failures),
    billedMinutes: sum(list, (r) => r.billedMinutes),
    cost: cents(sum(list, (r) => r.cost)),
    unpricedJobs: sum(list, (r) => r.unpricedJobs),
    waits: sum(list, (r) => r.waits),
    quickStarts: sum(list, (r) => r.quickStarts),
    runnerFailures: sum(list, (r) => r.runnerFailures),
    stat: sampleStat(list[0] ? (list[0].stat.medianMs ?? 0) / 1000 : 0, jobs),
  };
}

/** A provider's jobs in the sample (ledger.ts). Only a few providers have any. */
export function sampleProviderReport(provider: string, days: number): ProviderReport {
  const lanes = sampleLanes(days).filter((lane) => lane.runner.provider === provider);
  const runners = sampleRunners(lanes);
  const total = sampleTotals(runners);
  const workflows = groupLanes(lanes, workflowOf)
    .slice(0, 5)
    .map(([, rows]) => ({
      repository: rows[0]!.repository,
      workflow: rows[0]!.workflow,
      jobs: tally(rows).runs,
    }));
  return {
    provider,
    days,
    pricesChecked: PRICES_CHECKED,
    ...total,
    runners,
    workflows,
    prices: ratePrices(BASE_BOOK, provider),
  };
}

// How a sample provider's share drifts over the window: Blacksmith takes over from GitHub.
const SAMPLE_DRIFT: Partial<Record<ProviderId, number>> = { blacksmith: 0.6, github: -0.5 };

export function sampleProvidersOverview(
  days: number,
  { now = Date.now(), per = "day" }: { now?: number; per?: ChartPer } = {},
): ProvidersOverview {
  const hosted = sampleLanes(days).filter((lane) => lane.runner.provider !== "machine");
  const providers = groupLanes(hosted, (lane) => lane.runner.provider).map(([provider, lanes]) => {
    const runners = sampleRunners(lanes);
    const totals = sampleTotals(runners);
    const drift = SAMPLE_DRIFT[provider as ProviderId] ?? 0;
    return {
      provider: provider as ProviderId,
      ...totals,
      runners,
      priorBilledMinutes: Math.round(totals.billedMinutes * (1 - drift / 2)),
    };
  });
  const hourly = per === "hour" && days <= 2;
  const bucketMs = hourly ? HOUR_MS : per === "week" || days > 31 ? 7 * DAY_MS : DAY_MS;
  const count = Math.max(1, Math.ceil((days * DAY_MS) / bucketMs));
  const origin = barStart(
    hourly ? "hour" : bucketMs > DAY_MS ? "week" : "day",
    now - (count - 1) * bucketMs,
  );
  // The same made-up value in [0, 1) for a bucket and provider every time the page loads.
  const noise = (i: number, rank: number) => {
    const x = Math.sin((origin / bucketMs + i) * 12.9898 + rank * 78.233) * 43758.5453;
    return x - Math.floor(x);
  };
  const starts = Array.from({ length: count }, (_, i) => origin + i * bucketMs);
  // Each provider's minutes over the bars, which add up to its total.
  const bars = providers.map((p, rank) =>
    spread(
      p.billedMinutes,
      starts.map((start, i) => {
        const at = count === 1 ? 1 : i / (count - 1);
        // Weekends, and nights, are quiet.
        const when = new Date(start);
        const weekday = when.getDay();
        const hour = when.getHours();
        const night = hourly && (hour < 8 || hour >= 20);
        const weekend = bucketMs === DAY_MS && (weekday === 0 || weekday === 6);
        const quiet = night ? 0.2 : weekend ? 0.3 : 1;
        // Volume grows over the window, so weekly bars show a trend.
        const growth = 0.8 + 0.4 * at;
        const drift = SAMPLE_DRIFT[p.provider] ?? 0;
        // Real CI comes in bursts: busy days, quiet days, and smaller providers that only take
        // jobs now and then.
        const burst = noise(i + 101, rank) > 0.85 ? 2.4 : 1;
        const idle = rank > 0 && noise(i + 211, rank) < 0.1 + rank * 0.06;
        const wobble = idle && i < count - 1 ? 0 : (0.35 + 1.3 * noise(i, rank)) * burst;
        return (1 + drift * (at - 0.5)) * wobble * quiet * growth;
      }),
    ),
  );
  const buckets = starts.map((start, i) => ({
    start,
    minutes: Object.fromEntries(providers.map((p, rank) => [p.provider, bars[rank]![i]!])),
  }));
  return { days, pricesChecked: PRICES_CHECKED, providers, bucketMs, buckets };
}
