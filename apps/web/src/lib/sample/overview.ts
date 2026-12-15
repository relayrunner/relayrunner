// The Overview page's report for the dev preview (lib/sample/answers.ts), like GET /api/overview.
// A month of CI for a team that runs most Linux jobs on its own machines and hosted providers,
// with iOS builds still on GitHub-hosted macOS runners.
import type {
  OverviewBucket,
  OverviewComparison,
  OverviewJob,
  OverviewJobType,
  OverviewReport,
  OverviewSkipReason,
  OverviewTotals,
} from "@relayrunner/api-types";
import {
  BASE_BOOK,
  RATES,
  type RunnerPlatform,
  runnerPlatform,
  runnerSize,
} from "@relayrunner/providers";
import { DAY_MS } from "@/lib/job-times";
import { hasTrend, seededRandom } from "./shared";

const S = 1000;

// GitHub's hosted runners by system, smallest first. GPU runners have no system to match. Standard
// macOS differs by image, so it counts as the 3 vCPUs of the Apple silicon one macos-latest picks.
const GITHUB_RUNNERS = Object.keys(RATES.github)
  .flatMap((rate) => {
    const system = rate.includes("gpu") ? null : runnerPlatform("github", rate);
    const vcpus = rate === "macos" ? 3 : runnerSize("github", rate)?.vcpus;
    return system && vcpus ? [{ rate, system, vcpus }] : [];
  })
  .toSorted((a, b) => a.vcpus - b.vcpus);

/**
 * A minute on the GitHub-hosted runner a job compares with: the same system, and the fewest vCPUs
 * that still has as many as the job's runner. Null when GitHub has no such runner.
 */
function githubPerMinute(system: RunnerPlatform | "gpu", vcpus: number, at: number) {
  const match = GITHUB_RUNNERS.find((r) => r.system === system && r.vcpus >= vcpus);
  return match ? BASE_BOOK.usd("github", match.rate, at) : null;
}

// Where 30 days of jobs ran: provider, system, vCPUs, jobs, billed minutes, USD per minute.
type Runner = [string, RunnerPlatform | "gpu", number, number, number, number];
const RUNNERS: Runner[] = [
  ["machine", "linux", 8, 3200, 7400, 0],
  ["machine", "macos", 8, 1210, 2900, 0],
  ["blacksmith", "linux", 4, 1500, 3600, 0.008],
  ["blacksmith", "linux", 16, 760, 3900, 0.032],
  ["blacksmith", "arm", 8, 270, 1200, 0.01],
  // Bigger than any GitHub Arm runner.
  ["blacksmith", "arm", 96, 20, 140, 0.12],
  ["github", "linux", 2, 1100, 3300, 0.006],
  ["github", "macos", 3, 420, 2200, 0.062],
  ["github", "windows", 2, 300, 900, 0.01],
  ["depot", "linux", 8, 500, 1500, 0.016],
  ["depot", "macos", 8, 140, 500, 0.08],
  ["namespace", "gpu", 4, 40, 160, 0.09],
];

// repo, workflow, job, runs over 30 days, mean time (s), USD per minute where it ran.
const JOBS: [string, string, string, number, number, number][] = [
  ["acme/web", "CI", "e2e", 480, 372, 0.032],
  ["acme/ios", "Release", "build-ios-archive", 62, 1120, 0.062],
  ["acme/ios", "CI", "test-ios", 110, 545, 0.062],
  ["acme/ios", "CI", "build-simulator", 140, 214, 0.08],
  ["acme/web", "CI", "build", 1180, 168, 0.008],
];

// Job types by billed minutes over 30 days, with their median job time (s) at the start of the
// range and at its end.
const TYPES: [string, number, number, number][] = [
  ["build", 9800, 168, 141],
  ["test", 8600, 214, 196],
  ["e2e", 5200, 402, 351],
  ["lint", 1900, 46, 38],
  ["deploy", 1300, 95, 92],
  ["other", 900, 60, 58],
];

const cents = (usd: number) => Math.round(usd * 100) / 100;
const sum = <T>(rows: T[], value: (row: T) => number) =>
  rows.reduce((total, row) => total + value(row), 0);

/** `total` split across `weights`, in whole units that add up to it. */
function spread(total: number, weights: number[], unit = 1) {
  const all = weights.reduce((a, b) => a + b, 0) || 1;
  let left = Math.round(total / unit);
  return weights.map((weight, i) => {
    const part = i === weights.length - 1 ? left : Math.round(((total / unit) * weight) / all);
    left -= part;
    return part * unit;
  });
}

/** The comparison with GitHub-hosted runners, for `scale` months priced at `at`. */
function compare(scale: number, at: number): OverviewComparison {
  const systems = new Map<RunnerPlatform, OverviewComparison["systems"][number]>();
  const skipped = new Map<OverviewSkipReason, OverviewComparison["skipped"][number]>();
  for (const [provider, system, vcpus, jobs, minutes, perMinute] of RUNNERS) {
    const runs = Math.round(jobs * scale);
    const cost = cents(minutes * scale * perMinute);
    const github = provider === "machine" ? null : githubPerMinute(system, vcpus, at);
    if (system === "gpu" || github === null) {
      const reason = provider === "machine" ? "machine" : system === "gpu" ? "gpu" : "size";
      const row = skipped.get(reason) ?? { reason, jobs: 0, cost: 0 };
      skipped.set(reason, { ...row, jobs: row.jobs + runs, cost: cents(row.cost + cost) });
      continue;
    }
    const row = systems.get(system) ?? { system, jobs: 0, cost: 0, githubCost: 0 };
    systems.set(system, {
      system,
      jobs: row.jobs + runs,
      cost: cents(row.cost + cost),
      githubCost: cents(row.githubCost + minutes * scale * github),
    });
  }
  return {
    systems: [...systems.values()].toSorted((a, b) => b.githubCost - a.githubCost),
    skipped: [...skipped.values()],
  };
}

export function sampleOverview({ from, to }: { from: number; to: number }): OverviewReport {
  const days = Math.max(1, Math.round((to - from) / DAY_MS));
  const scale = days / 30;
  const bucketMs = days > 31 ? 7 * DAY_MS : DAY_MS;
  const first = Math.floor(from / DAY_MS) * DAY_MS;
  const count = Math.max(1, Math.ceil((to - first) / bucketMs));
  const starts = Array.from({ length: count }, (_, i) => first + i * bucketMs);
  const random = seededRandom(11);
  const noise = () => random() - 0.5;

  const comparison = compare(scale, to);
  const total = {
    jobs: Math.round(sum(RUNNERS, (r) => r[3]) * scale),
    minutes: Math.round(sum(RUNNERS, (r) => r[4]) * scale),
    cost: cents(sum(RUNNERS, (r) => r[4] * r[5]) * scale),
    comparedCost: cents(sum(comparison.systems, (s) => s.cost)),
    githubCost: cents(sum(comparison.systems, (s) => s.githubCost)),
  };

  // Weekdays busy, weekends quiet; weeks all alike.
  const weights = starts.map((start) => {
    const weekday = new Date(start).getUTCDay();
    const base = bucketMs > DAY_MS ? 1 : weekday === 0 || weekday === 6 ? 0.22 : 1;
    return base * (0.85 + random() * 0.3);
  });
  const along = (i: number) => (count > 1 ? i / (count - 1) : 1);
  const jobs = spread(total.jobs, weights);
  const minutes = spread(total.minutes, weights);
  // Spend falls as more jobs move to machines; the same jobs on GitHub would have cost the same.
  const falling = weights.map((w, i) => w * (1.15 - 0.3 * along(i)));
  const cost = spread(total.cost, falling, 0.01);
  const comparedCost = spread(total.comparedCost, falling, 0.01);
  const githubCost = spread(total.githubCost, weights, 0.01);
  // One busy day when every machine was taken and jobs queued.
  const busy = Math.round(count * 0.42);

  const buckets: OverviewBucket[] = starts.map((start, i) => {
    const t = along(i);
    const quiet = jobs[i]! < total.jobs / count / 2;
    const failShare = i === busy ? 0.081 : 0.03 + random() * 0.018;
    return {
      start,
      jobs: jobs[i]!,
      failed: Math.round(jobs[i]! * failShare),
      runP50Ms: Math.round((134 - 22 * t + noise() * 10) * S),
      runP90Ms: Math.round((470 - 95 * t + noise() * 40) * S),
      waitP50Ms: Math.round((i === busy ? 19 : Math.max(2, 13 - 8 * t + noise() * 3)) * S),
      waitP90Ms: Math.round(
        (i === busy ? 156 : quiet ? 24 + noise() * 8 : 82 - 38 * t + noise() * 14) * S,
      ),
      minutes: minutes[i]!,
      cost: cents(cost[i]!),
      comparedCost: cents(comparedCost[i]!),
      githubCost: cents(githubCost[i]!),
    };
  });

  const jobTypes: OverviewJobType[] = TYPES.map(([type, minutes, start, end]) => ({
    type,
    minutes: Math.round(minutes * scale),
    runP50Ms: Math.round(((start + end) / 2) * S),
    buckets: buckets.map((_, i) => {
      // The busy day queued jobs behind each other, so tests ran slower on shared caches.
      const slow = i === busy && type === "test" ? 1.18 : 1;
      return Math.round((start + (end - start) * along(i)) * slow * (1 + noise() * 0.06) * S);
    }),
  }));

  const providers = [...new Set(RUNNERS.map(([provider]) => provider))]
    .map((provider) => {
      const rows = RUNNERS.filter((r) => r[0] === provider);
      return {
        provider,
        jobs: Math.round(sum(rows, (r) => r[3]) * scale),
        minutes: Math.round(sum(rows, (r) => r[4]) * scale),
        cost: cents(sum(rows, (r) => r[4] * r[5]) * scale),
      };
    })
    .toSorted((a, b) => b.jobs - a.jobs);

  const topJobs: OverviewJob[] = JOBS.map(([repository, workflow, job, runs, avg, perMinute]) => {
    const scaled = Math.max(1, Math.round(runs * scale));
    return {
      repository,
      workflow,
      job,
      runs: scaled,
      avgMs: avg * S,
      cost: cents(((scaled * avg) / 60) * perMinute),
    };
  }).toSorted((a, b) => b.cost - a.cost);

  const totals: OverviewTotals = {
    ...total,
    failed: sum(buckets, (b) => b.failed),
    runP50Ms: 124 * S,
    runP90Ms: 418 * S,
    waitP50Ms: 6 * S,
    waitP90Ms: 48 * S,
  };
  // The month before: fewer jobs, slower, and more of them on GitHub-hosted runners.
  const prior: OverviewTotals = {
    jobs: Math.round(totals.jobs * 0.92),
    failed: Math.round(totals.failed * 1.08),
    runP50Ms: 141 * S,
    runP90Ms: 452 * S,
    waitP50Ms: 14 * S,
    waitP90Ms: 83 * S,
    minutes: Math.round(totals.minutes * 0.95),
    cost: cents(totals.cost * 1.12),
    comparedCost: cents(total.comparedCost * 1.1),
    githubCost: cents(total.githubCost * 1.02),
  };

  return {
    days,
    bucketMs,
    totals,
    prior: hasTrend(days) ? prior : null,
    buckets,
    jobTypes,
    comparison,
    providers,
    jobs: topJobs,
  };
}
