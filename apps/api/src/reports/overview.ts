// The Overview page (GET /api/overview): a range of a workspace's CI at a glance. Its jobs, failures,
// job and queue times and spend a bar at a time, what the same jobs would have cost on GitHub-hosted
// runners, which providers ran them, and the jobs that cost the most.
//
// Read from the shared job rollup (src/reports/job-rollup-read.ts): the bars, totals, comparison
// and providers from its hour rows, so bars start at the reader's own midnight, and the top jobs
// from job_detail_day. Only jobs a runner ran count (ran = 1). Percentiles come from the rollup's
// histograms, within about 5%.
//
// Spend is each job's stored cost (src/ingest/job-cost.ts). A job with none, such as one the run
// history import read (src/ingest/run-history.ts), is priced here at its runner's rate for the hour
// or day it ran, as the Providers page prices it.
import {
  GITHUB_LABELS,
  githubMatch,
  labelOfEnvironment,
  type PriceBook,
  runnerPlatform,
  type RunnerPlatform,
} from "@relayrunner/providers";
import type {
  OverviewBucket,
  OverviewComparison,
  OverviewJob,
  OverviewProvider,
  OverviewReport,
  OverviewSkipReason,
  OverviewTotals,
} from "@relayrunner/api-types";
import type { Db } from "../db/index.ts";
import { addHistogram, type Histogram, histogramPercentile } from "../ingest/job-histogram.ts";
import { loadWorkspacePriceBook } from "../providers/prices/prices.ts";
import { environmentFor, MACHINE } from "./environments.ts";
import { readJobDetail, readJobRollup, rollupReachesBack } from "./job-rollup-read.ts";
import { labelProviders, minuteRate } from "./provider-report.ts";
import { jobOs } from "./runner-rates.ts";
import {
  type Buckets,
  bucketStarts,
  type ReportWindow,
  type Window,
  windowDays,
} from "./report-window.ts";

/** The jobs that cost the most, at most this many. */
export const TOP_JOBS = 5;

const MICROS = 1_000_000;

/** A rollup row's runner and spend: what its cost and its GitHub comparison read. */
interface RunnerRow {
  // The rollup's runner key (environmentFor) and a sample of its jobs' labels and runner group.
  runner: string;
  labels: string;
  runnerGroupName: string;
  provider: string;
  public: number;
  roundedMinutes: number;
  costMicros: number;
  unpricedMinutes: number;
}

const usd = (value: number) => Math.round(value * 100) / 100;

/** What a runner row's jobs cost, and what they would have cost on GitHub-hosted runners. */
interface Priced {
  provider: string;
  cost: number;
  /** Null when the jobs can't be compared, with why in `skipped`. */
  github: number | null;
  system: RunnerPlatform | null;
  skipped: OverviewSkipReason | null;
}

/** Prices runner rows at `at`, remembering what each runner's labels say. */
function pricer(book: PriceBook) {
  const providerOf = labelProviders();
  return (row: RunnerRow, at: number): Priced => {
    const labels = JSON.parse(row.labels) as string[];
    const group = row.runnerGroupName || null;
    const provider = row.runner.startsWith(MACHINE)
      ? "machine"
      : row.provider || providerOf(row.labels, group);
    const isPrivate = row.public ? false : null;
    const rate = provider === "machine" ? 0 : minuteRate(book, labels, group, isPrivate, at);
    const cost = row.costMicros / MICROS + row.unpricedMinutes * rate;
    const base = { provider, cost, github: null, system: null };
    if (provider === "machine") return { ...base, skipped: "machine" };

    const env = environmentFor(labels, group, null);
    const label = labelOfEnvironment(env.key);
    if (provider === "github") {
      // The same runner on both sides. A larger runner's label may not name its rate.
      const system = runnerPlatform("github", label) ?? jobOs(labels);
      return { ...base, github: cost, system, skipped: null };
    }
    if (labels.some((l) => l.toLowerCase().includes("gpu"))) return { ...base, skipped: "gpu" };
    const system = runnerPlatform(provider, label);
    const vcpus = env.size?.vcpus;
    if (!system || !vcpus) return { ...base, skipped: "unknown" };
    const match = githubMatch(system, vcpus);
    if (!match) return { ...base, skipped: "size" };
    // GitHub's standard runners are free in public repos; its larger runners never are.
    const standard = match === "macos" || Object.hasOwn(GITHUB_LABELS, match);
    const githubRate = row.public && standard ? 0 : (book.usd("github", match, at) ?? 0);
    return { ...base, github: row.roundedMinutes * githubRate, system, skipped: null };
  };
}

/** A rollup row of jobs that ran, as the bars read it. */
type HourRow = RunnerRow & {
  at: number;
  jobs: number;
  failed: number;
  okRunHist: Histogram;
  waitHist: Histogram;
};

/** A bar's or the range's sums, before percentiles. */
interface Sums {
  jobs: number;
  failed: number;
  minutes: number;
  cost: number;
  compared: number | null;
  github: number | null;
  runs: Histogram;
  waits: Histogram;
}

const emptySums = (): Sums => ({
  jobs: 0,
  failed: 0,
  minutes: 0,
  cost: 0,
  compared: null,
  github: null,
  runs: {},
  waits: {},
});

function add(sums: Sums, row: HourRow, priced: Priced) {
  sums.jobs += row.jobs;
  sums.failed += row.failed;
  sums.minutes += row.roundedMinutes;
  sums.cost += priced.cost;
  if (priced.github !== null) {
    sums.compared = (sums.compared ?? 0) + priced.cost;
    sums.github = (sums.github ?? 0) + priced.github;
  }
  addHistogram(sums.runs, row.okRunHist);
  addHistogram(sums.waits, row.waitHist);
}

// A percentile in whole ms: the middle of the histogram bucket it lands in.
function percentile(histogram: Histogram, p: number) {
  const ms = histogramPercentile(histogram, p);
  return ms === null ? null : Math.round(ms);
}

function totalsOf(sums: Sums): OverviewTotals {
  return {
    jobs: sums.jobs,
    failed: sums.failed,
    runP50Ms: percentile(sums.runs, 0.5),
    runP90Ms: percentile(sums.runs, 0.9),
    waitP50Ms: percentile(sums.waits, 0.5),
    waitP90Ms: percentile(sums.waits, 0.9),
    minutes: sums.minutes,
    cost: usd(sums.cost),
    comparedCost: sums.compared === null ? null : usd(sums.compared),
    githubCost: sums.github === null ? null : usd(sums.github),
  };
}

/** The installation's rollup rows of jobs that ran in `window`. */
async function ranRows(db: Db, installationId: number, { from, to }: Window, now: number) {
  return (await readJobRollup(db, installationId, from, to, now)).filter((row) => row.ran === 1);
}

/** The window's totals, for the trend. */
async function windowTotals(
  db: Db,
  installationId: number,
  window: Window,
  book: PriceBook,
  now: number,
) {
  const price = pricer(book);
  const sums = emptySums();
  for (const row of await ranRows(db, installationId, window, now))
    add(sums, row, price(row, row.at));
  return totalsOf(sums);
}

export async function overviewReport(
  db: Db,
  workspaceId: string,
  installationId: number | null,
  window: ReportWindow,
  buckets: Buckets,
  now = Date.now(),
): Promise<OverviewReport> {
  const starts = bucketStarts(window, buckets);
  const bars = starts.map(emptySums);
  const total = emptySums();
  const providers = new Map<string, OverviewProvider>();
  const systems = new Map<RunnerPlatform, OverviewComparison["systems"][number]>();
  const skipped = new Map<OverviewSkipReason, OverviewComparison["skipped"][number]>();
  const byJob = new Map<string, OverviewJob & { runMs: number }>();
  let prior: OverviewTotals | null = null;

  if (installationId !== null) {
    const book = await loadWorkspacePriceBook(db, { workspaceId }, now);
    const price = pricer(book);
    const [rows, detail, reach] = await Promise.all([
      ranRows(db, installationId, window, now),
      readJobDetail(db, installationId, window.from, window.to),
      rollupReachesBack(db, installationId, now),
    ]);
    if (window.prior.from >= reach)
      prior = await windowTotals(db, installationId, window.prior, book, now);

    for (const row of rows) {
      const i = Math.min(
        starts.length - 1,
        Math.max(0, Math.floor((row.at - buckets.origin) / buckets.bucketMs)),
      );
      const priced = price(row, row.at);
      add(bars[i]!, row, priced);
      add(total, row, priced);
      const provider = providers.get(priced.provider) ?? {
        provider: priced.provider,
        jobs: 0,
        minutes: 0,
        cost: 0,
      };
      provider.jobs += row.jobs;
      provider.minutes += row.roundedMinutes;
      provider.cost += priced.cost;
      providers.set(priced.provider, provider);
      if (priced.skipped) {
        const reason = priced.skipped;
        const skip = skipped.get(reason) ?? { reason, jobs: 0, cost: 0 };
        skip.jobs += row.jobs;
        skip.cost += priced.cost;
        skipped.set(reason, skip);
      } else if (priced.system && priced.github !== null) {
        const system = systems.get(priced.system) ?? {
          system: priced.system,
          jobs: 0,
          cost: 0,
          githubCost: 0,
        };
        system.jobs += row.jobs;
        system.cost += priced.cost;
        system.githubCost += priced.github;
        systems.set(priced.system, system);
      }
    }

    for (const row of detail) {
      // A day's least busy jobs, summed past job_detail_day's cap: in no job of their own.
      if (row.repositoryId === 0 && !row.job) continue;
      const key = JSON.stringify([row.repositoryId, row.workflow, row.job]);
      const entry = byJob.get(key) ?? {
        repository: row.repository,
        workflow: row.workflow,
        job: row.job,
        runs: 0,
        avgMs: 0,
        cost: 0,
        runMs: 0,
      };
      entry.runs += row.jobs;
      entry.runMs += row.runMs;
      entry.cost += price(row, row.at).cost;
      byJob.set(key, entry);
    }
  }

  const jobs = [...byJob.values()]
    .sort((a, b) => b.cost - a.cost || b.runs - a.runs)
    .slice(0, TOP_JOBS)
    .map(({ runMs, ...job }) => ({
      ...job,
      avgMs: Math.round(runMs / job.runs),
      cost: usd(job.cost),
    }));

  return {
    days: windowDays(window),
    bucketMs: buckets.bucketMs,
    totals: totalsOf(total),
    prior,
    buckets: bars.map((bar, i): OverviewBucket => ({ start: starts[i]!, ...totalsOf(bar) })),
    comparison: {
      systems: [...systems.values()]
        .map((s) => ({ ...s, cost: usd(s.cost), githubCost: usd(s.githubCost) }))
        .sort((a, b) => b.githubCost - a.githubCost),
      skipped: [...skipped.values()].map((s) => ({ ...s, cost: usd(s.cost) })),
    },
    providers: [...providers.values()]
      .map((p) => ({ ...p, cost: usd(p.cost) }))
      .sort((a, b) => b.jobs - a.jobs),
    jobs,
  };
}
