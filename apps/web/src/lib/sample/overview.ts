// The Overview page's report for the dev preview (lib/sample/answers.ts), like GET /api/overview.
// A month of CI for a team that runs most Linux jobs on its own machines and hosted providers,
// with iOS builds still on GitHub-hosted macOS runners.
import type {
  OverviewBucket,
  OverviewComparison,
  OverviewJob,
  OverviewReport,
  OverviewSkipReason,
  OverviewTotals,
} from "@relayrunner/api-types";
import { BASE_BOOK, githubMatch, listRate, type RunnerPlatform } from "@relayrunner/providers";
import { DAY_MS } from "@/lib/job-times";
import { hasTrend, linuxPrice, seededRandom } from "./shared";

const S = 1000;

/**
 * A minute on the GitHub-hosted runner a job compares with (githubMatch), or null when GitHub has
 * no such runner.
 */
export function githubPerMinute(system: RunnerPlatform | "gpu", vcpus: number, at: number) {
  const match = system === "gpu" ? null : githubMatch(system, vcpus);
  return match ? BASE_BOOK.usd("github", match, at) : null;
}

// Real list prices per minute, for the runners linuxPrice doesn't cover.
const blacksmithArm = (vcpus: number) =>
  listRate(BASE_BOOK, "blacksmith", `blacksmith-${vcpus}vcpu-ubuntu-2404-arm`) ?? 0;
const DEPOT_MAC = listRate(BASE_BOOK, "depot", "depot-macos-latest") ?? 0;
const github = (system: RunnerPlatform, vcpus: number) =>
  githubPerMinute(system, vcpus, Date.now()) ?? 0;
const linux = (provider: string, vcpus: number) => linuxPrice(provider, vcpus) ?? 0;

// Where 30 days of jobs ran: provider, system, vCPUs, jobs, billed minutes, USD per minute.
type Runner = [string, RunnerPlatform | "gpu", number, number, number, number];
const RUNNERS: Runner[] = [
  ["machine", "linux", 8, 3200, 7400, 0],
  ["machine", "macos", 8, 1210, 2900, 0],
  ["blacksmith", "linux", 4, 1500, 3600, linux("blacksmith", 4)],
  ["blacksmith", "linux", 16, 760, 3900, linux("blacksmith", 16)],
  ["blacksmith", "arm", 8, 270, 1200, blacksmithArm(8)],
  // Bigger than any GitHub Arm runner.
  ["blacksmith", "arm", 96, 20, 140, blacksmithArm(96)],
  ["github", "linux", 2, 1100, 3300, github("linux", 2)],
  ["github", "macos", 3, 420, 2200, github("macos", 3)],
  ["github", "windows", 2, 300, 900, github("windows", 2)],
  ["depot", "linux", 8, 500, 1500, linux("depot", 8)],
  ["depot", "macos", 8, 140, 500, DEPOT_MAC],
  ["namespace", "linux", 4, 90, 260, linux("namespace", 4)],
  ["github", "gpu", 4, 40, 160, BASE_BOOK.usd("github", "linux-4-core-gpu", Date.now()) ?? 0],
];

// What included minutes cover in 30 days: GitHub Team's 3,000 Linux 2-core minutes ($18), and
// Blacksmith's 3,000 2-vCPU minutes ($12). They cover the month's first jobs, all of them compared
// with GitHub-hosted runners, where GitHub's would cover the same $18.
const INCLUDED = { github: [3000, 18], blacksmith: [3000, 12] } as const;
const COVERED = INCLUDED.github[1] + INCLUDED.blacksmith[1];

// repo, workflow, job, runs over 30 days, mean time (s), USD per minute where it ran.
const JOBS: [string, string, string, number, number, number][] = [
  ["acme/web", "CI", "e2e", 480, 372, linux("blacksmith", 16)],
  ["acme/ios", "Release", "build-ios-archive", 62, 1120, github("macos", 3)],
  ["acme/ios", "CI", "test-ios", 110, 545, github("macos", 3)],
  ["acme/ios", "CI", "build-simulator", 140, 214, DEPOT_MAC],
  ["acme/web", "CI", "build", 1180, 168, linux("blacksmith", 4)],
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
  // The included minutes come off Linux, where the month's first jobs ran.
  const linux = systems.get("linux");
  if (linux)
    systems.set("linux", {
      ...linux,
      cost: cents(linux.cost - COVERED * scale),
      githubCost: cents(linux.githubCost - INCLUDED.github[1] * scale),
    });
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
    cost: cents((sum(RUNNERS, (r) => r[4] * r[5]) - COVERED) * scale),
    includedCost: cents(COVERED * scale),
    comparedCost: cents(sum(comparison.systems, (s) => s.cost)),
    githubCost: cents(sum(comparison.systems, (s) => s.githubCost)),
    githubIncludedCost: cents(INCLUDED.github[1] * scale),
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
  const includedCost = spread(total.includedCost, weights, 0.01);
  const comparedCost = spread(total.comparedCost, falling, 0.01);
  const githubCost = spread(total.githubCost, weights, 0.01);
  const githubIncludedCost = spread(total.githubIncludedCost, weights, 0.01);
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
      includedCost: cents(includedCost[i]!),
      comparedCost: cents(comparedCost[i]!),
      githubCost: cents(githubCost[i]!),
      githubIncludedCost: cents(githubIncludedCost[i]!),
    };
  });

  const providers = [...new Set(RUNNERS.map(([provider]) => provider))]
    .map((provider) => {
      const rows = RUNNERS.filter((r) => r[0] === provider);
      const included = Object.hasOwn(INCLUDED, provider)
        ? INCLUDED[provider as keyof typeof INCLUDED][1] * scale
        : 0;
      return {
        provider,
        jobs: Math.round(sum(rows, (r) => r[3]) * scale),
        minutes: Math.round(sum(rows, (r) => r[4]) * scale),
        cost: cents(sum(rows, (r) => r[4] * r[5]) * scale - included),
        includedCost: cents(included),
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
    includedCost: totals.includedCost,
    comparedCost: cents(total.comparedCost * 1.1),
    githubCost: cents(total.githubCost * 1.02),
    githubIncludedCost: totals.githubIncludedCost,
  };

  return {
    days,
    bucketMs,
    totals,
    prior: hasTrend(days) ? prior : null,
    buckets,
    comparison,
    providers,
    included: Object.entries(INCLUDED).map(([provider, [minutes, cost]]) => ({
      provider,
      minutes,
      usd: null,
      platforms: null,
      cost: cents(cost * scale),
    })),
    jobs: topJobs,
  };
}
