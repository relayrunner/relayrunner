// The Overview page's report for the dev preview (lib/sample/answers.ts), like GET /api/overview.
// It adds up the sample's jobs (ledger.ts).
import type {
  OverviewBucket,
  OverviewComparison,
  OverviewJob,
  OverviewReport,
  OverviewSkipReason,
  OverviewTotals,
} from "@relayrunner/api-types";
import { BASE_BOOK, githubMatch, type RunnerPlatform } from "@relayrunner/providers";
import { DAY_MS } from "@/lib/job-times";
import {
  groupLanes,
  INCLUDED_MINUTES,
  includedUsed,
  jobOf,
  type Lane,
  lengthAt,
  PUBLIC_REPO,
  sampleLanes,
  spread,
  sum,
  tally,
} from "./ledger";
import { hasTrend, seededRandom } from "./shared";

const S = 1000;

/**
 * A minute on the GitHub-hosted runner a job compares with (githubMatch), or null when GitHub has
 * no such runner.
 */
export function githubPerMinute(system: RunnerPlatform | "gpu", vcpus: number, at: number) {
  const match = system === "gpu" ? null : githubMatch(system, vcpus);
  return match ? BASE_BOOK.usd("github", match, at) : null;
}

const cents = (usd: number) => Math.round(usd * 100) / 100;
const spreadUsd = (usd: number, weights: number[]) =>
  spread(usd * 100, weights).map((each) => each / 100);

/**
 * The comparison with GitHub-hosted runners, priced at `at`. The included minutes come off Linux,
 * where the month's first jobs ran: GitHub's own would cover some on either side.
 */
function compare(lanes: Lane[], included: number, limit: number, at: number) {
  const systems = new Map<RunnerPlatform, OverviewComparison["systems"][number]>();
  const skipped = new Map<OverviewSkipReason, OverviewComparison["skipped"][number]>();
  for (const { runner, repository, runs, minutes, cost } of lanes) {
    const { provider, system, vcpus } = runner;
    const github = provider === "machine" ? null : githubPerMinute(system, vcpus, at);
    if (system === "gpu" || github === null) {
      const reason = provider === "machine" ? "machine" : system === "gpu" ? "gpu" : "size";
      const row = skipped.get(reason) ?? { reason, jobs: 0, cost: 0 };
      skipped.set(reason, { ...row, jobs: row.jobs + runs, cost: row.cost + cost });
      continue;
    }
    const row = systems.get(system) ?? { system, jobs: 0, cost: 0, githubCost: 0 };
    systems.set(system, {
      system,
      jobs: row.jobs + runs,
      cost: row.cost + cost,
      githubCost: row.githubCost + (repository === PUBLIC_REPO ? 0 : minutes * github),
    });
  }
  const linux = systems.get("linux");
  // A short window's jobs wouldn't have used them all.
  const githubIncluded = Math.min(limit, linux?.githubCost ?? 0);
  if (linux) {
    linux.cost -= included;
    linux.githubCost -= githubIncluded;
  }
  return {
    systems: [...systems.values()]
      .map((row) => ({ ...row, cost: cents(row.cost), githubCost: cents(row.githubCost) }))
      .toSorted((a, b) => b.githubCost - a.githubCost),
    skipped: [...skipped.values()].map((row) => ({ ...row, cost: cents(row.cost) })),
    githubIncluded,
  };
}

export function sampleOverview({ from, to }: { from: number; to: number }): OverviewReport {
  const days = Math.max(1, Math.round((to - from) / DAY_MS));
  const lanes = sampleLanes(days);
  const bucketMs = days > 31 ? 7 * DAY_MS : DAY_MS;
  const first = Math.floor(from / DAY_MS) * DAY_MS;
  const count = Math.max(1, Math.ceil((to - first) / bucketMs));
  const starts = Array.from({ length: count }, (_, i) => first + i * bucketMs);
  const random = seededRandom(11);
  const noise = () => random() - 0.5;

  const included = {
    github: includedUsed("github", days),
    blacksmith: includedUsed("blacksmith", days),
  };
  const covered = included.github.cost + included.blacksmith.cost;
  // Had every job run on GitHub-hosted runners, they'd have used its included minutes first.
  const { githubIncluded, ...comparison } = compare(lanes, covered, included.github.limitCost, to);
  const all = tally(lanes);
  const total = {
    jobs: all.runs,
    minutes: all.minutes,
    cost: cents(all.cost - covered),
    includedCost: cents(covered),
    comparedCost: cents(sum(comparison.systems, (s) => s.cost)),
    githubCost: cents(sum(comparison.systems, (s) => s.githubCost)),
    githubIncludedCost: cents(githubIncluded),
  };
  const typicalMs = lengthAt(lanes, 0.5) * S;
  const slowMs = lengthAt(lanes, 0.9) * S;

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
  const cost = spreadUsd(total.cost, falling);
  const includedCost = spreadUsd(total.includedCost, weights);
  const comparedCost = spreadUsd(total.comparedCost, falling);
  const githubCost = spreadUsd(total.githubCost, weights);
  const githubIncludedCost = spreadUsd(total.githubIncludedCost, weights);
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
      runP50Ms: Math.round(typicalMs * (1.09 - 0.18 * t + noise() * 0.08)),
      runP90Ms: Math.round(slowMs * (1.12 - 0.23 * t + noise() * 0.1)),
      waitP50Ms: Math.round((i === busy ? 19 : Math.max(2, 13 - 8 * t + noise() * 3)) * S),
      waitP90Ms: Math.round(
        (i === busy ? 156 : quiet ? 24 + noise() * 8 : 82 - 38 * t + noise() * 14) * S,
      ),
      minutes: minutes[i]!,
      cost: cost[i]!,
      includedCost: includedCost[i]!,
      comparedCost: comparedCost[i]!,
      githubCost: githubCost[i]!,
      githubIncludedCost: githubIncludedCost[i]!,
    };
  });

  const providers = groupLanes(lanes, (lane) => lane.runner.provider).map(([provider, rows]) => {
    const { runs, minutes, cost } = tally(rows);
    const free = included[provider as keyof typeof included]?.cost ?? 0;
    return {
      provider,
      jobs: runs,
      minutes,
      cost: cents(cost - free),
      includedCost: cents(free),
    };
  });

  const topJobs: OverviewJob[] = groupLanes(lanes, jobOf)
    .map(([, rows]) => {
      const { repository, workflow, job } = rows[0]!;
      const { runs, runSeconds, cost } = tally(rows);
      const avgMs = Math.round((runSeconds / runs) * S);
      return { repository, workflow, job, runs, avgMs, cost: cents(cost) };
    })
    .toSorted((a, b) => b.cost - a.cost)
    .slice(0, 5);

  const totals: OverviewTotals = {
    ...total,
    failed: sum(buckets, (b) => b.failed),
    runP50Ms: Math.round(typicalMs),
    runP90Ms: Math.round(slowMs),
    waitP50Ms: 6 * S,
    waitP90Ms: 48 * S,
  };
  // The month before: fewer jobs, slower, and more of them on GitHub-hosted runners.
  const prior: OverviewTotals = {
    jobs: Math.round(totals.jobs * 0.92),
    failed: Math.round(totals.failed * 1.08),
    runP50Ms: Math.round(typicalMs * 1.14),
    runP90Ms: Math.round(slowMs * 1.08),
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
    included: Object.entries(included).map(([provider, { cost }]) => ({
      provider,
      minutes: INCLUDED_MINUTES[provider as keyof typeof included],
      usd: null,
      platforms: null,
      cost: cents(cost),
    })),
    jobs: topJobs,
  };
}
