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
// or day it ran, as the Providers page prices it. Then the minutes GitHub's and Blacksmith's plans
// include each month come off it (./included-minutes.ts), counted in the order jobs ran from the
// start of each month, so the rows from the month's start to the range's are read too. The GitHub
// side of the comparison gets GitHub's included minutes the same way. The top jobs stay at list
// price: which of them the included minutes covered only says which ran first.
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
  OverviewIncluded,
  OverviewJob,
  OverviewProvider,
  OverviewReport,
  OverviewSkipReason,
  OverviewTotals,
} from "@relayrunner/api-types";
import type { Db } from "../db/index.ts";
import { addHistogram, type Histogram, histogramPercentile } from "../ingest/job-histogram.ts";
import { cycleStart } from "../providers/minutes/actions-billing.ts";
import { loadWorkspacePriceBook } from "../providers/prices/prices.ts";
import { HOUR_MS } from "../time.ts";
import { environmentFor, MACHINE } from "./environments.ts";
import {
  type Allowances,
  blacksmithIncludedMinutes,
  githubIncludedMinutes,
  includedLedger,
  type IncludedProvider,
  loadAllowances,
} from "./included-minutes.ts";
import { readJobDetail, readJobRollup, rollupReachesBack } from "./job-rollup-read.ts";
import { labelProviders, minuteRate } from "./provider-report.ts";
import { freeInPublicRepos, jobOs } from "./runner-rates.ts";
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

/**
 * What a runner row's jobs cost at list price, and what they would have cost on GitHub-hosted
 * runners, with the included minutes each would use.
 */
interface Priced {
  provider: string;
  cost: number;
  /** Null when the jobs can't be compared, with why in `skipped`. */
  github: number | null;
  system: RunnerPlatform | null;
  skipped: OverviewSkipReason | null;
  /** The provider's included minutes the jobs used where they ran, and would on GitHub-hosted. */
  included: number;
  githubIncluded: number;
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
    const base = { provider, cost, github: null, system: null, included: 0, githubIncluded: 0 };
    if (provider === "machine") return { ...base, skipped: "machine" };

    const env = environmentFor(labels, group, null);
    const label = labelOfEnvironment(env.key);
    const vcpus = env.size?.vcpus;
    if (provider === "github") {
      // The same runner on both sides. A larger runner's label may not name its rate.
      const system = runnerPlatform("github", label) ?? jobOs(labels);
      const included = githubIncludedMinutes(cost, freeInPublicRepos(labels, group));
      return { ...base, github: cost, system, skipped: null, included, githubIncluded: included };
    }
    if (provider === "blacksmith")
      base.included = blacksmithIncludedMinutes(row.roundedMinutes, vcpus);
    if (labels.some((l) => l.toLowerCase().includes("gpu"))) return { ...base, skipped: "gpu" };
    const system = runnerPlatform(provider, label);
    if (!system || !vcpus) return { ...base, skipped: "unknown" };
    const match = githubMatch(system, vcpus);
    if (!match) return { ...base, skipped: "size" };
    // GitHub's standard runners are free in public repos; its larger runners never are.
    const standard = match === "macos" || Object.hasOwn(GITHUB_LABELS, match);
    const githubRate = row.public && standard ? 0 : (book.usd("github", match, at) ?? 0);
    const github = row.roundedMinutes * githubRate;
    const githubIncluded = githubIncludedMinutes(github, standard);
    return { ...base, github, system, skipped: null, githubIncluded };
  };
}

/** A priced row with what included minutes covered of it, in USD, where it ran and on GitHub. */
type Counted = Priced & { covered: number; githubCovered: number };

/**
 * Prices rows and takes off what included minutes covered. Give it rows oldest first, from the
 * start of the first one's month: the count of each month's minutes runs across calls.
 */
function counter(price: ReturnType<typeof pricer>, allowances: Allowances) {
  const ledger = includedLedger(allowances);
  // What GitHub's included minutes would have covered had every compared job run there.
  const githubLedger = includedLedger({ github: allowances.github });
  return (row: RunnerRow, at: number): Counted => {
    const priced = price(row, at);
    const share = ledger(priced.provider, at, priced.included);
    const githubShare =
      priced.github === null ? 0 : githubLedger("github", at, priced.githubIncluded);
    return {
      ...priced,
      covered: priced.cost * share,
      githubCovered: (priced.github ?? 0) * githubShare,
    };
  };
}

const byTime = <T extends { at: number }>(rows: T[]) => rows.toSorted((a, b) => a.at - b.at);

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

function add(sums: Sums, row: HourRow, counted: Counted) {
  sums.jobs += row.jobs;
  sums.failed += row.failed;
  sums.minutes += row.roundedMinutes;
  sums.cost += counted.cost - counted.covered;
  sums.included += counted.covered;
  if (counted.github !== null) {
    sums.compared = (sums.compared ?? 0) + counted.cost - counted.covered;
    sums.github = (sums.github ?? 0) + counted.github - counted.githubCovered;
    sums.githubIncluded += counted.githubCovered;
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
    includedCost: usd(sums.included),
    comparedCost: sums.compared === null ? null : usd(sums.compared),
    githubCost: sums.github === null ? null : usd(sums.github),
    githubIncludedCost: sums.github === null ? null : usd(sums.githubIncluded),
  };
}

/** The installation's rollup rows of jobs that ran in `window`. */
async function ranRows(db: Db, installationId: number, { from, to }: Window, now: number) {
  return (await readJobRollup(db, installationId, from, to, now)).filter((row) => row.ran === 1);
}

/**
 * The rows between the start of `from`'s month and `from`, which used included minutes before the
 * range: the count of them starts there. None when `from` is the month's start.
 */
async function leadRows(db: Db, installationId: number, from: number, now: number) {
  const start = cycleStart(new Date(from)).getTime();
  const to = Math.floor(from / HOUR_MS) * HOUR_MS;
  if (start >= to) return [];
  const rows = await ranRows(db, installationId, { from: start, to }, now);
  return rows.filter((row) => row.at < to);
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
  let allowances: Allowances = {};
  const covered = new Map<string, number>();

  if (installationId !== null) {
    const book = await loadWorkspacePriceBook(db, { workspaceId }, now);
    const price = pricer(book);
    const [rows, detail, reach, loaded] = await Promise.all([
      ranRows(db, installationId, window, now),
      readJobDetail(db, installationId, window.from, window.to),
      rollupReachesBack(db, installationId, now),
      loadAllowances(db, installationId),
    ]);
    allowances = loaded;
    const withPrior = window.prior.from >= reach;
    const first = withPrior ? window.prior.from : window.from;
    const [lead, priorRows, gap] = await Promise.all([
      leadRows(db, installationId, first, now),
      withPrior ? ranRows(db, installationId, window.prior, now) : [],
      withPrior && window.prior.to < window.from
        ? ranRows(db, installationId, { from: window.prior.to, to: window.from }, now)
        : [],
    ]);
    // One count of included minutes, oldest rows first, from the first range's month on.
    const count = counter(price, allowances);
    for (const row of byTime(lead)) count(row, row.at);
    if (withPrior) {
      const sums = emptySums();
      for (const row of byTime(priorRows)) add(sums, row, count(row, row.at));
      prior = totalsOf(sums);
    }
    for (const row of byTime(gap)) count(row, row.at);

    for (const row of byTime(rows)) {
      const i = Math.min(
        starts.length - 1,
        Math.max(0, Math.floor((row.at - buckets.origin) / buckets.bucketMs)),
      );
      const counted = count(row, row.at);
      const net = counted.cost - counted.covered;
      add(bars[i]!, row, counted);
      add(total, row, counted);
      const provider = providers.get(counted.provider) ?? {
        provider: counted.provider,
        jobs: 0,
        minutes: 0,
        cost: 0,
        includedCost: 0,
      };
      provider.jobs += row.jobs;
      provider.minutes += row.roundedMinutes;
      provider.cost += net;
      provider.includedCost += counted.covered;
      providers.set(counted.provider, provider);
      covered.set(counted.provider, (covered.get(counted.provider) ?? 0) + counted.covered);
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

  // The providers with included minutes that ran jobs in the range.
  const included: OverviewIncluded[] = Object.entries(allowances)
    .filter(([provider]) => covered.has(provider))
    .map(([provider, minutes]) => ({
      provider: provider as IncludedProvider,
      minutes,
      cost: usd(covered.get(provider)!),
    }))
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
