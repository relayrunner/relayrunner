// The Overview page's report for the dev preview (lib/sample/answers.ts), like GET /api/overview.
// A month of CI for a team that runs most Linux jobs on its own machines and hosted providers,
// with iOS builds still on GitHub-hosted macOS runners.
import type {
  OverviewBucket,
  OverviewComparison,
  OverviewJob,
  OverviewJobTime,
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

// About 40 jobs across six repos: repo, workflow, job, matrix legs per run, runs a weekday, its
// usual median (s), and how it changed over the range. "drift" moves it by `pct` steadily over the
// range; "recent" moves it by `pct` for the last `days` days.
type Drift = ["flat"] | ["drift", number] | ["recent", number, number];
type SampleJob = [string, string, string, number, number, number, Drift];
const FLAT: Drift = ["flat"];
const TIMED_JOBS: SampleJob[] = [
  ["acme/web", "CI", "lint", 1, 30, 42, FLAT],
  ["acme/web", "CI", "typecheck", 1, 30, 68, FLAT],
  ["acme/web", "CI", "unit", 1, 30, 92, ["drift", -0.08]],
  ["acme/web", "CI", "build", 1, 28, 168, FLAT],
  // Twelve shards, one job. A slower test setup landed eight days ago.
  ["acme/web", "CI", "e2e", 12, 20, 372, ["recent", 0.3, 8]],
  ["acme/web", "CI", "bundle-size", 1, 28, 55, FLAT],
  ["acme/web", "CI", "a11y", 1, 10, 140, FLAT],
  ["acme/web", "Storybook", "storybook", 1, 10, 210, FLAT],
  ["acme/web", "Preview", "deploy-preview", 1, 14, 190, FLAT],
  ["acme/web", "Nightly", "e2e-full", 1, 1, 1800, FLAT],
  ["acme/api", "Test", "integration", 1, 7, 270, ["drift", 0.36]],
  ["acme/api", "Test", "unit", 1, 25, 75, FLAT],
  ["acme/api", "Test", "contract-tests", 4, 6, 260, FLAT],
  ["acme/api", "CI", "lint", 1, 25, 35, ["drift", 0.1]],
  ["acme/api", "CI", "openapi-lint", 1, 20, 28, FLAT],
  ["acme/api", "CI", "docker-image", 1, 7, 302, ["drift", -0.3]],
  ["acme/api", "CI", "migrations-check", 1, 6, 120, FLAT],
  ["acme/api", "Security", "codeql", 1, 3, 400, FLAT],
  ["acme/api", "Load", "load-test", 1, 1, 900, FLAT],
  ["acme/ios", "CI", "test-ios", 1, 4, 545, FLAT],
  ["acme/ios", "CI", "build-simulator", 1, 5, 214, FLAT],
  ["acme/ios", "CI", "snapshot-tests", 1, 4, 380, FLAT],
  ["acme/ios", "CI", "lint-swift", 1, 8, 40, FLAT],
  ["acme/ios", "Release", "build-ios-archive", 1, 2, 1120, FLAT],
  ["acme/mobile", "CI", "android-build", 1, 9, 330, ["drift", -0.28]],
  ["acme/mobile", "CI", "android-test", 3, 9, 280, FLAT],
  ["acme/mobile", "CI", "lint", 1, 9, 50, FLAT],
  ["acme/mobile", "CI", "detox-e2e", 4, 5, 600, FLAT],
  ["acme/mobile", "Build iOS", "build-ios", 1, 3, 871, FLAT],
  ["acme/infra", "Plan", "terraform-plan", 1, 6, 254, FLAT],
  ["acme/infra", "Plan", "tflint", 1, 6, 30, FLAT],
  ["acme/infra", "Plan", "policy-check", 1, 6, 45, FLAT],
  ["acme/infra", "Plan", "cost-estimate", 1, 6, 60, FLAT],
  ["acme/infra", "Deploy", "terraform-apply", 1, 2, 310, FLAT],
  ["acme/docs", "CI", "build-site", 1, 8, 95, ["drift", -0.35]],
  ["acme/docs", "CI", "link-check", 1, 8, 120, ["drift", 0.3]],
  ["acme/docs", "CI", "spellcheck", 1, 8, 25, FLAT],
  ["acme/docs", "CI", "screenshots", 1, 4, 200, FLAT],
  ["acme/docs", "Preview", "preview", 1, 6, 80, FLAT],
  ["acme/docs", "Release", "publish", 1, 1, 150, FLAT],
];
const REPOS = [...new Set(TIMED_JOBS.map(([repo]) => repo))];

// The fewest runs a job needs, in its baseline and in a bucket, to count.
const MIN_RUNS = 5;

/** Each job against its own median from before the range, as GET /api/overview works it out. */
function sampleJobTime(starts: number[], bucketMs: number, to: number): OverviewJobTime {
  const random = seededRandom(23);
  const days = (starts.length * bucketMs) / DAY_MS;
  const sums = starts.map(() => ({ weight: 0, change: 0 }));
  let compared = 0;
  let slower = 0;
  let faster = 0;
  let biggest: OverviewJobTime["biggestSlowdown"] = null;
  TIMED_JOBS.forEach(([repository, workflow, job, legs, perDay, usual, drift]) => {
    if (perDay * days * 0.77 < MIN_RUNS) return;
    let weight = 0;
    let change = 0;
    let added = 0;
    let latest: number | null = null;
    starts.forEach((start, i) => {
      // Weekdays busy, weekends quiet.
      const weekday = new Date(start).getUTCDay();
      const busy = bucketMs > DAY_MS ? 5.7 : weekday === 0 || weekday === 6 ? 0.35 : 1;
      const runs = Math.round(perDay * busy * (0.85 + random() * 0.3));
      if (runs < MIN_RUNS) return;
      const along = starts.length > 1 ? i / (starts.length - 1) : 1;
      const shift =
        drift[0] === "drift"
          ? drift[1] * along
          : drift[0] === "recent" && start + bucketMs > to - drift[2] * DAY_MS
            ? drift[1]
            : 0;
      const median = usual * (1 + shift) * (1 + (random() - 0.5) * 0.05);
      const minutes = (runs * legs * median) / 60;
      const ratio = median / usual - 1;
      sums[i]!.weight += minutes;
      sums[i]!.change += minutes * ratio;
      weight += minutes;
      change += minutes * ratio;
      added += (runs * legs * (median - usual)) / 60;
      latest = median - usual;
    });
    if (!weight) return;
    compared++;
    const mean = change / weight;
    if (Math.abs(mean) >= 0.1 && Math.abs(mean * usual) >= 15) {
      if (mean > 0) slower++;
      else faster++;
    }
    if (added > 0 && latest !== null && (!biggest || added > biggest.addedMinutes))
      biggest = {
        repositoryId: REPOS.indexOf(repository) + 1,
        repository,
        workflow,
        job,
        addedMs: Math.round(latest * S),
        addedMinutes: Math.round(added),
      };
  });
  const weight = sum(sums, (b) => b.weight);
  const pct = (fraction: number) => Math.round(fraction * 1000) / 10;
  return {
    points: starts.map((at, i) => ({
      at,
      changePct: sums[i]!.weight ? pct(sums[i]!.change / sums[i]!.weight) : null,
    })),
    overallChangePct: weight ? pct(sum(sums, (b) => b.change) / weight) : null,
    compared,
    slower,
    faster,
    biggestSlowdown: biggest,
  };
}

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
    jobTime: hasTrend(days) ? sampleJobTime(starts, bucketMs, to) : null,
    comparison,
    providers,
    jobs: topJobs,
  };
}
