// Provider reports for the dev preview (lib/sample/answers.ts), like GET /api/providers and
// /api/providers/:provider.
import {
  BASE_BOOK,
  githubRate,
  listRate,
  PRICES_CHECKED,
  type ProviderId,
  ratePrices,
  runnerSize,
} from "@relayrunner/providers";
import { DAY_MS, type Stat } from "../job-times";
import {
  type ChartPer,
  type ProviderCounts,
  type ProviderReport,
  type ProviderRunner,
  type ProvidersOverview,
  barStart,
} from "../providers.ts";
import { sampleStat } from "./job-times.ts";

const HOUR_MS = 3_600_000;

const cents = (usd: number) => Math.round(usd * 1000) / 1000;

const sum = <T>(list: T[], pick: (item: T) => number) => list.reduce((n, x) => n + pick(x), 0);

// How long a job takes by the runner's vCPUs, whoever runs it. The numbers are made up and the
// providers are real, so none is faster, quicker to start or more reliable than another here: only
// their list prices differ. The public demo shows these pages (docs/demo.md).
const HOSTED_SECONDS: Record<number, number> = { 2: 228, 4: 150, 8: 96, 16: 65 };

// A sample runner type: `jobs` jobs, 3% of them failed, around the seconds its size takes. A runner
// of no known size takes 5 minutes.
function sampleRunner(
  provider: ProviderId,
  label: string,
  detail: string,
  jobs: number,
): ProviderRunner {
  const size = runnerSize(provider, provider === "github" ? "linux-2-core" : label);
  const medianS = HOSTED_SECONDS[size?.vcpus ?? 0] ?? 302;
  const billedMinutes = jobs * Math.ceil(medianS / 60);
  const perMinute =
    provider === "github"
      ? githubRate(BASE_BOOK, "linux-2-core")
      : listRate(BASE_BOOK, provider, label);
  return {
    // The API keys GitHub runners by their rate.
    key: `${provider}:${provider === "github" ? "linux-2-core" : label}`,
    label,
    detail,
    ...(size && { size }),
    jobs,
    failures: Math.round(jobs * 0.03),
    billedMinutes,
    waits: jobs,
    quickStarts: Math.round(jobs * 0.95),
    runnerFailures: Math.round(jobs * 0.002),
    perMinute,
    cost: perMinute === null ? 0 : cents(billedMinutes * perMinute),
    unpricedJobs: perMinute === null ? jobs : 0,
    stat: sampleStat(medianS, jobs),
  };
}

const SAMPLE_RUNNERS: Partial<Record<ProviderId, ProviderRunner[]>> = {
  blacksmith: [
    sampleRunner("blacksmith", "blacksmith-2vcpu-ubuntu-2404", "Blacksmith", 872),
    sampleRunner("blacksmith", "blacksmith-4vcpu-ubuntu-2404", "Blacksmith", 410),
    sampleRunner("blacksmith", "blacksmith-8vcpu-ubuntu-2404", "Blacksmith", 281),
    sampleRunner("blacksmith", "blacksmith-16vcpu-ubuntu-2404-arm", "Blacksmith", 40),
  ],
  github: [sampleRunner("github", "ubuntu-latest", "GitHub-hosted", 410)],
  depot: [sampleRunner("depot", "depot-ubuntu-24.04", "Depot", 96)],
  ubicloud: [sampleRunner("ubicloud", "ubicloud-standard-2", "Ubicloud", 174)],
  other: [sampleRunner("other", "gpu-runner", "Self-hosted", 57)],
};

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

/** Made-up numbers for the dev server with auth off. Only a few providers have jobs. */
export function sampleProviderReport(provider: string, days: number): ProviderReport {
  const runners = SAMPLE_RUNNERS[provider as ProviderId] ?? [];
  const total = sampleTotals(runners);
  const workflows = [
    { repository: "acme/web", workflow: "CI", jobs: Math.round(total.jobs * 0.48) },
    { repository: "acme/api", workflow: "Test", jobs: Math.round(total.jobs * 0.31) },
    { repository: "acme/cli", workflow: "Release", jobs: Math.round(total.jobs * 0.13) },
  ].filter((w) => w.jobs > 0);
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
  const providers = Object.entries(SAMPLE_RUNNERS)
    .map(([provider, runners]) => {
      const totals = sampleTotals(runners);
      const drift = SAMPLE_DRIFT[provider as ProviderId] ?? 0;
      return {
        provider: provider as ProviderId,
        ...totals,
        runners,
        priorBilledMinutes: Math.round(totals.billedMinutes * (1 - drift / 2)),
      };
    })
    .sort((a, b) => b.jobs - a.jobs);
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
  const buckets = Array.from({ length: count }, (_, i) => {
    const at = count === 1 ? 1 : i / (count - 1);
    // Weekends, and nights, are quiet.
    const when = new Date(origin + i * bucketMs);
    const weekday = when.getDay();
    const hour = when.getHours();
    const night = hourly && (hour < 8 || hour >= 20);
    const weekend = bucketMs === DAY_MS && (weekday === 0 || weekday === 6);
    const quiet = night ? 0.2 : weekend ? 0.3 : 1;
    // Volume grows over the window, so weekly bars show a trend.
    const growth = 0.8 + 0.4 * at;
    return {
      start: origin + i * bucketMs,
      minutes: Object.fromEntries(
        providers.map((p, rank) => {
          const drift = SAMPLE_DRIFT[p.provider] ?? 0;
          // Real CI comes in bursts: busy days, quiet days, and smaller providers that only take
          // jobs now and then.
          const roll = noise(i, rank);
          const burst = noise(i + 101, rank) > 0.85 ? 2.4 : 1;
          const idle = rank > 0 && noise(i + 211, rank) < 0.1 + rank * 0.06;
          const wobble = idle ? 0 : (0.35 + 1.3 * roll) * burst;
          const share = (1 + drift * (at - 0.5)) * wobble * quiet;
          return [p.provider, Math.round((p.billedMinutes / count) * share * growth)];
        }),
      ),
    };
  });
  return { days, pricesChecked: PRICES_CHECKED, providers, bucketMs, buckets };
}
