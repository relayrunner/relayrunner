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
// or day it ran, as the Providers page prices it. Then what providers' plans include each month
// (minutes, or a credit) comes off it (./included-minutes.ts), counted in the order jobs ran from the
// start of each month, so the rows from the month's start to the range's are read too. The GitHub
// side of the comparison gets GitHub's included minutes the same way. The top jobs stay at list
// price: which of them the included minutes covered only says which ran first.
import {
  billsBySecond,
  GITHUB_LABELS,
  githubMatch,
  isProviderId,
  labelOfEnvironment,
  type PriceBook,
  providerOfEnvironment,
  runnerPlatform,
  type RunnerPlatform,
} from "@relayrunner/providers";
import type {
  OverviewBucket,
  OverviewComparison,
  OverviewIncluded,
  OverviewJob,
  OverviewProvider,
  OverviewReport,
  OverviewSkipReason,
  OverviewTotals,
} from "@relayrunner/api-types";
import { DEFAULT_RESET_DAY, periodStart } from "@relayrunner/runner-order";
import type { Db } from "../db/index.ts";
import { addHistogram, type Histogram, histogramPercentile } from "../ingest/job-histogram.ts";
import { isCatalogProvider } from "../providers/catalog/provider-catalog.ts";
import { loadWorkspacePriceBook } from "../providers/prices/prices.ts";
import { DAY_MS, HOUR_MS, utcDay } from "../time.ts";
import { environmentFor, MACHINE } from "./environments.ts";
import {
  includedLedger,
  type JobUse,
  loadPools,
  platformOf,
  type Pool,
} from "./included-minutes.ts";
import { d1Source, type JobSource } from "./job-source.ts";
import {
  overviewMarks,
  type RanRow,
  readJobSpend,
  readRanHours,
  rollupReachesBack,
} from "./job-rollup-read.ts";
import { minuteRate } from "./minute-rates.ts";
import { freeInPublicRepos, jobOs, tenths } from "./runner-rates.ts";
import { type Buckets, bucketStarts, type ReportWindow, windowDays } from "./report-window.ts";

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
  runMs: number;
  roundedMinutes: number;
  costMicros: number;
  unpricedMinutes: number;
}

const usd = (value: number) => Math.round(value * 100) / 100;

/**
 * What a runner row's jobs cost at list price, and what they would have cost on GitHub-hosted
 * runners, with the included minutes each would use.
 */
interface Priced {
  provider: string;
  /** Billed minutes, as the provider bills them. */
  minutes: number;
  cost: number;
  /** Null when the jobs can't be compared, with why in `skipped`. */
  github: number | null;
  system: RunnerPlatform | null;
  skipped: OverviewSkipReason | null;
  /** The jobs as included minutes read them where they ran, and on GitHub-hosted runners. */
  use: JobUse | null;
  githubUse: JobUse | null;
}

/** Work out the billing unit, any missing rate and the comparable GitHub runner for a set of labels. */
function describeRunner(book: PriceBook, row: RunnerRow, stored: string, at: number) {
  const labels = JSON.parse(row.labels) as string[];
  const group = row.runnerGroupName || null;
  const env = environmentFor(labels, group, null);
  const label = labelOfEnvironment(env.key);
  const inferred = providerOfEnvironment(env.key, isCatalogProvider);
  // The billing unit follows the labels even when the rollup recorded a different cost provider.
  const seconds = isProviderId(inferred) && billsBySecond(inferred, label);
  const provider = stored || inferred;
  if (provider === "machine") return { provider, seconds, rate: 0, os: null };
  const rate = row.unpricedMinutes
    ? minuteRate(book, labels, group, row.public ? false : null, at)
    : 0;
  const vcpus = env.size?.vcpus;
  const system = runnerPlatform(provider, label);
  const os = system ?? jobOs(labels);
  const standard = provider === "github" && freeInPublicRepos(labels, group);
  const gpu = labels.some((l) => l.toLowerCase().includes("gpu"));
  const match = system && vcpus ? githubMatch(system, vcpus) : null;
  return { rate, seconds, provider, vcpus, system, os, standard, gpu, match };
}

/** Prices each row at its own time, with its own visibility and stored spend. */
function pricer(book: PriceBook) {
  const runners = new Map<string, ReturnType<typeof describeRunner>>();
  return (row: RunnerRow, at: number): Priced => {
    const stored = row.runner.startsWith(MACHINE) ? "machine" : row.provider;
    // Only minutes without a stored price need a rate. Split those by visibility and price period.
    const rateKey = row.unpricedMinutes
      ? `${row.public}:${book.changes.findLastIndex((change) => change <= at)}`
      : "";
    const key = `${rateKey}\0${stored}\0${row.labels}\0${row.runnerGroupName}`;
    let runner = runners.get(key);
    if (!runner) {
      runner = describeRunner(book, row, stored, at);
      runners.set(key, runner);
    }
    const { provider } = runner;
    const minutes = runner.seconds ? row.runMs / 60_000 : row.roundedMinutes;
    // New per-second rows are wholly recorded or wholly unpriced. Only older mixed
    // rows lack the split, so retain their former estimate until they are rebuilt.
    let unpriced = row.unpricedMinutes;
    if (runner.seconds && unpriced)
      unpriced =
        unpriced === row.roundedMinutes ? minutes : (minutes * unpriced) / row.roundedMinutes;
    const cost = row.costMicros / MICROS + unpriced * runner.rate;
    const none = { github: null, system: null, use: null, githubUse: null };
    if (runner.os === null) return { provider, minutes, cost, ...none, skipped: "machine" };

    const { vcpus, system, match } = runner;
    const use: JobUse = {
      provider,
      cost,
      minutes,
      vcpus,
      platform: platformOf(runner.os),
      standard: runner.standard,
    };
    const base = { provider, minutes, cost, ...none, use };
    if (provider === "github")
      // The same runner on both sides. A larger runner's label may not name its rate.
      return {
        ...base,
        github: cost,
        system: runner.os,
        skipped: null,
        githubUse: use,
      };
    if (runner.gpu) return { ...base, skipped: "gpu" };
    if (!system || !vcpus) return { ...base, skipped: "unknown" };
    if (!match) return { ...base, skipped: "size" };
    // GitHub's standard runners are free in public repos; its larger runners never are.
    const standard = match === "macos" || Object.hasOwn(GITHUB_LABELS, match);
    const githubRate = row.public && standard ? 0 : (book.usd("github", match, at) ?? 0);
    const github = row.roundedMinutes * githubRate;
    const githubUse = {
      ...use,
      provider: "github",
      minutes: row.roundedMinutes,
      cost: github,
      standard,
    };
    return { ...base, github, system, skipped: null, githubUse };
  };
}

/**
 * A priced row with what included minutes covered of it in USD, where it ran and on GitHub, and
 * the pool (an index into the pools) it drew on.
 */
type Counted = Priced & { covered: number; githubCovered: number; pool: number | null };

/**
 * Prices rows and takes off what included minutes covered. Give it rows oldest first, from the
 * start of the first one's month: the count of each month's minutes runs across calls.
 */
function counter(price: ReturnType<typeof pricer>, pools: Pool[]) {
  const ledger = includedLedger(pools);
  // What GitHub's included minutes would have covered had every compared job run there.
  const githubLedger = includedLedger(pools.filter((p) => p.provider === "github"));
  return (row: RunnerRow, at: number): Counted => {
    const priced = price(row, at);
    const drew = priced.use && ledger(priced.use, at);
    const githubShare = (priced.githubUse && githubLedger(priced.githubUse, at)?.share) ?? 0;
    return {
      ...priced,
      covered: priced.cost * (drew?.share ?? 0),
      githubCovered: (priced.github ?? 0) * githubShare,
      pool: drew?.pool ?? null,
    };
  };
}

const byTime = <T extends { at: number }>(rows: T[]) => rows.toSorted((a, b) => a.at - b.at);

/** A bar's or the range's sums, before percentiles. */
interface Sums {
  jobs: number;
  failed: number;
  minutes: number;
  cost: number;
  included: number;
  compared: number | null;
  github: number | null;
  githubIncluded: number;
  runs: Histogram;
  waits: Histogram;
}

const emptySums = (): Sums => ({
  jobs: 0,
  failed: 0,
  minutes: 0,
  cost: 0,
  included: 0,
  compared: null,
  github: null,
  githubIncluded: 0,
  runs: {},
  waits: {},
});

function addCounts(sums: Sums, row: RanRow, counted: Counted) {
  sums.jobs += row.jobs;
  sums.failed += row.failed;
  sums.minutes += counted.minutes;
  sums.cost += counted.cost - counted.covered;
  sums.included += counted.covered;
  if (counted.github !== null) {
    sums.compared = (sums.compared ?? 0) + counted.cost - counted.covered;
    sums.github = (sums.github ?? 0) + counted.github - counted.githubCovered;
    sums.githubIncluded += counted.githubCovered;
  }
}

function add(sums: Sums, row: RanRow, counted: Counted) {
  addCounts(sums, row, counted);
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
    minutes: tenths(sums.minutes),
    cost: usd(sums.cost),
    includedCost: usd(sums.included),
    comparedCost: sums.compared === null ? null : usd(sums.compared),
    githubCost: sums.github === null ? null : usd(sums.github),
    githubIncludedCost: sums.github === null ? null : usd(sums.githubIncluded),
  };
}

/**
 * Where to read rows from for a range from `from`: the start of the earliest of the pools' months it's
 * in, since the jobs before the range used the month's included minutes first.
 */
const monthStart = (from: number, pools: Pool[]) =>
  Math.min(
    ...[DEFAULT_RESET_DAY, ...pools.map((pool) => pool.resetDay)].map((day) =>
      periodStart(from, day).getTime(),
    ),
  );

const hourOf = (at: number) => Math.floor(at / HOUR_MS) * HOUR_MS;

/** Whether a row is in a range from `from`: from its hour on, or a day most of which is after it. */
const startsIn = (row: RanRow, from: number) =>
  row.at >= (row.wholeDay ? utcDay(hourOf(from) + DAY_MS / 2) : hourOf(from));

export async function overviewReport(
  db: Db,
  workspaceId: string,
  installationId: number | null,
  window: ReportWindow,
  buckets: Buckets,
  now = Date.now(),
  /** The plan a provider says the workspace is on, by provider, for its included minutes. */
  plans: Partial<Record<string, string | null>> = {},
  /** Where single jobs are read from: D1 when there is none. */
  jobSource?: JobSource,
): Promise<OverviewReport> {
  const starts = bucketStarts(window, buckets);
  const bars = starts.map(emptySums);
  const total = emptySums();
  const providers = new Map<string, OverviewProvider>();
  const systems = new Map<RunnerPlatform, OverviewComparison["systems"][number]>();
  const skipped = new Map<OverviewSkipReason, OverviewComparison["skipped"][number]>();
  const byJob = new Map<string, OverviewJob & { runMs: number }>();
  let prior: OverviewTotals | null = null;
  let pools: Pool[] = [];
  // What each pool covered in the range, and the providers that ran jobs.
  const covered = new Map<number, number>();
  const ran = new Set<string>();

  if (installationId !== null) {
    const source = jobSource ?? d1Source(db, installationId);
    const [book, marks, reach, loaded] = await Promise.all([
      loadWorkspacePriceBook(db, { workspaceId }, now),
      overviewMarks(db, installationId),
      rollupReachesBack(db, installationId, now),
      loadPools(db, installationId, plans),
    ]);
    const price = pricer(book);
    pools = loaded;
    const withPrior = window.prior.from >= reach;
    const from = monthStart(withPrior ? window.prior.from : window.from, pools);
    const [all, spend] = await Promise.all([
      readRanHours(db, installationId, marks, { from, to: window.to }, now, source),
      readJobSpend(db, installationId, marks, window, source),
    ]);
    const rows = all.filter((row) => startsIn(row, window.from));
    const earlier = all.filter((row) => !startsIn(row, window.from));
    const priorFrom = hourOf(window.prior.from);
    const inPrior = (at: number) => withPrior && at >= priorFrom && at < window.prior.to;
    // One count of included minutes, oldest rows first, from the first range's month on. Only the
    // range before's rows add up to its totals; the rest only use included minutes.
    const count = counter(price, pools);
    const priorSums = emptySums();
    for (const row of byTime(earlier)) {
      const counted = count(row, row.at);
      if (inPrior(row.at)) add(priorSums, row, counted);
    }
    if (withPrior) prior = totalsOf(priorSums);

    for (const row of byTime(rows)) {
      const i = Math.min(
        starts.length - 1,
        Math.max(0, Math.floor((row.at - buckets.origin) / buckets.bucketMs)),
      );
      const counted = count(row, row.at);
      const net = counted.cost - counted.covered;
      add(bars[i]!, row, counted);
      addCounts(total, row, counted);
      const provider = providers.get(counted.provider) ?? {
        provider: counted.provider,
        jobs: 0,
        minutes: 0,
        cost: 0,
        includedCost: 0,
      };
      provider.jobs += row.jobs;
      provider.minutes += counted.minutes;
      provider.cost += net;
      provider.includedCost += counted.covered;
      providers.set(counted.provider, provider);
      ran.add(counted.provider);
      if (counted.pool !== null)
        covered.set(counted.pool, (covered.get(counted.pool) ?? 0) + counted.covered);
      if (counted.skipped) {
        const reason = counted.skipped;
        const skip = skipped.get(reason) ?? { reason, jobs: 0, cost: 0 };
        skip.jobs += row.jobs;
        skip.cost += net;
        skipped.set(reason, skip);
      } else if (counted.system && counted.github !== null) {
        const system = systems.get(counted.system) ?? {
          system: counted.system,
          jobs: 0,
          cost: 0,
          githubCost: 0,
        };
        system.jobs += row.jobs;
        system.cost += net;
        system.githubCost += counted.github - counted.githubCovered;
        systems.set(counted.system, system);
      }
    }

    // Each bar already counted its hours. Merge their histograms once per bar for the range.
    for (const bar of bars) {
      addHistogram(total.runs, bar.runs);
      addHistogram(total.waits, bar.waits);
    }

    for (const row of spend) {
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
      entry.cost += row.unpricedMinutes ? price(row, row.at).cost : row.costMicros / MICROS;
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

  // The allowances of providers that ran jobs in the range.
  const included: OverviewIncluded[] = pools
    .map(({ provider, minutes, usd: credit, platforms }, i) => ({
      provider,
      minutes,
      usd: credit,
      platforms,
      cost: usd(covered.get(i) ?? 0),
    }))
    .filter((pool) => ran.has(pool.provider))
    .sort((a, b) => b.cost - a.cost);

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
      .map((p) => ({ ...p, cost: usd(p.cost), includedCost: usd(p.includedCost) }))
      .sort((a, b) => b.jobs - a.jobs),
    included,
    jobs,
  };
}
