// The provider pages: what this workspace's jobs did on each provider over the last few days, in
// total and per runner type, with an estimated cost. Read from the shared job rollup
// (src/reports/job-rollup-read.ts), so counts and minutes are exact and match Usage; median and p90
// times come from its histograms of every successful job in the window, within about 5%.
//
// Database cost: job_rollup_hour's rows in the window, and job_detail_day's for a provider's
// busiest workflows. Only the hours or days neither has settled are read from job_timing.
import { billedMinutesReader } from "./billed-minutes.ts";
import { perMinuteOf } from "./minute-rates.ts";
import { environmentFor } from "./environments.ts";
import { cents, freeInPublicRepos, tenths } from "./runner-rates.ts";
import { type PriceBook, PRICES_CHECKED, providerOfEnvironment } from "@relayrunner/providers";
import type { Db } from "../db/index.ts";
import { loadPriceBook, loadWorkspacePriceBook } from "../providers/prices/prices.ts";
import { loadStoredPriceFiles, providerPrices } from "../providers/prices/listed-prices.ts";
import { isCatalogProvider } from "../providers/catalog/provider-catalog.ts";
import {
  type Buckets,
  bucketStarts,
  hasTrend,
  type ReportWindow,
  type Window,
  windowDays,
} from "./report-window.ts";
import { confidence } from "./job-times.ts";
import {
  addHistogram,
  type Histogram,
  histogramCount,
  histogramPercentile,
} from "../ingest/job-histogram.ts";
import type { JobRollupRow } from "../ingest/job-rollup.ts";
import {
  installationOf,
  type RowRunner,
  rowRunners,
  settledJobDetail,
  settledJobRollup,
} from "./job-rollup-read.ts";
import type {
  Environment,
  ProviderCounts,
  ProviderMinutes,
  ProviderReport,
  ProviderRunner,
  ProvidersOverview,
  ProviderWorkflow,
  ShareBucket,
  Stat,
} from "@relayrunner/api-types";

const WORKFLOW_LIMIT = 5;

// What a group adds up as it goes.
interface Sums {
  jobs: number;
  successes: number;
  failures: number;
  billedMinutes: number;
  cost: number;
  unpricedJobs: number;
  waits: number;
  quickStarts: number;
  runnerFailures: number;
}

const zero = (): Sums => ({
  jobs: 0,
  successes: 0,
  failures: 0,
  billedMinutes: 0,
  cost: 0,
  unpricedJobs: 0,
  waits: 0,
  quickStarts: 0,
  runnerFailures: 0,
});

/** A job a runner started this soon after it queued counts as a quick start. */
export const QUICK_START_MS = 60_000;

interface Group extends Sums {
  provider: string;
  env: Environment;
  perMinute: number | null;
  times: Times;
}

// How long successful jobs ran and every job that ran waited.
interface Times {
  runs: Histogram;
  waits: Histogram;
}

const emptyTimes = (): Times => ({ runs: {}, waits: {} });

/** A rollup row of a provider's jobs that ran, and what ran them. */
type ProviderRow = JobRollupRow & { ranOn: RowRunner };

/** The workspace's rollup rows for jobs that ran on a provider in the window, not on a machine. */
export async function providerRows(
  db: Db,
  workspaceId: string,
  window: Window,
): Promise<ProviderRow[]> {
  const installationId = await installationOf(db, workspaceId);
  if (installationId === null) return [];
  const runnerOf = rowRunners();
  return (await settledJobRollup(db, installationId, window))
    .filter((row) => row.ran === 1)
    .map((row) => ({ ...row, ranOn: runnerOf(row) }))
    .filter((row) => row.ranOn.provider !== "machine");
}

// Every provider runner type the jobs used, by environment key. Several label sets can land on one
// (`ubuntu-latest` and `ubuntu-24.04`), each priced at the rate when its jobs ran.
function runnerGroups(
  book: PriceBook,
  rows: ProviderRow[],
  now: number,
  chart?: ReturnType<typeof minuteChart>,
) {
  const billedOn = billedMinutesReader();
  const groups = new Map<string, Group>();
  for (const row of rows) {
    const { labels, runnerGroupName, env, provider } = row.ranOn;
    const rateAt = (at: number) => perMinuteOf(book, provider, env, labels, runnerGroupName, at);
    const perMinute = rateAt(row.at);
    const billedMinutes = billedOn(row.labels, runnerGroupName, row.runMs, row.roundedMinutes);
    // GitHub's standard runners are free in public repos; larger runners and the services charge
    // either way.
    const free = row.public && provider === "github" && freeInPublicRepos(labels, runnerGroupName);
    // Shown at today's price.
    const group = groups.get(env.key) ?? {
      provider,
      env,
      perMinute: rateAt(now),
      ...zero(),
      times: emptyTimes(),
    };
    group.jobs += row.jobs;
    group.successes += row.succeeded;
    group.failures += row.failed;
    group.billedMinutes += billedMinutes;
    chart?.add(row.at, provider, billedMinutes);
    group.waits += row.waitedJobs;
    group.quickStarts += histogramCount(row.waitHist, QUICK_START_MS);
    group.runnerFailures += row.runnerFailures;
    if (perMinute === null) group.unpricedJobs += row.jobs;
    else if (!free) group.cost += billedMinutes * perMinute;
    addHistogram(group.times.runs, row.okRunHist);
    addHistogram(group.times.waits, row.waitHist);
    groups.set(env.key, group);
  }
  return [...groups.values()];
}

// Several groups' counts and times as one.
function totalOf(groups: Group[]) {
  const times = emptyTimes();
  const sums = zero();
  for (const group of groups) {
    addHistogram(times.runs, group.times.runs);
    addHistogram(times.waits, group.times.waits);
    for (const key of Object.keys(sums) as (keyof Sums)[]) sums[key] += group[key];
  }
  return countsOf(times, sums);
}

// Each group as a runner type, busiest first.
function runnersOf(groups: Group[]): ProviderRunner[] {
  return groups
    .map((group) => ({
      ...group.env,
      perMinute: group.perMinute,
      ...countsOf(group.times, group),
    }))
    .sort(
      (a, b) => b.jobs - a.jobs || a.label.localeCompare(b.label) || a.key.localeCompare(b.key),
    );
}

function countsOf(times: Times, c: Sums): ProviderCounts & { stat: Stat } {
  return {
    jobs: c.jobs,
    failures: c.failures,
    billedMinutes: tenths(c.billedMinutes),
    cost: cents(c.cost),
    unpricedJobs: c.unpricedJobs,
    waits: c.waits,
    quickStarts: c.quickStarts,
    runnerFailures: c.runnerFailures,
    stat: {
      runs: c.jobs,
      successes: c.successes,
      samples: c.successes,
      confidence: confidence(c.successes),
      medianMs: percentileMs(times.runs, 0.5),
      p90Ms: percentileMs(times.runs, 0.9),
      waitMs: percentileMs(times.waits, 0.5),
      trend: null,
    },
  };
}

/** A histogram's percentile in whole ms, or null when it's empty. */
export function percentileMs(histogram: Histogram, p: number) {
  const ms = histogramPercentile(histogram, p);
  return ms === null ? null : Math.round(ms);
}

// The workflows with the most jobs on one provider.
async function busiestWorkflows(
  db: Db,
  workspaceId: string,
  provider: string,
  window: Window,
): Promise<ProviderWorkflow[]> {
  const installationId = await installationOf(db, workspaceId);
  if (installationId === null) return [];
  const runnerOf = rowRunners();
  const workflows = new Map<string, ProviderWorkflow>();
  for (const row of await settledJobDetail(db, installationId, window)) {
    // Repository 0 is a day's least busy jobs summed together, in no workflow.
    if (!row.repositoryId || runnerOf(row).provider !== provider) continue;
    const key = `${row.repository}\u001f${row.workflow}`;
    const workflow = workflows.get(key) ?? {
      repository: row.repository,
      workflow: row.workflow,
      jobs: 0,
    };
    workflow.jobs += row.jobs;
    workflows.set(key, workflow);
  }
  return [...workflows.values()]
    .sort(
      (a, b) =>
        b.jobs - a.jobs ||
        a.workflow.localeCompare(b.workflow) ||
        a.repository.localeCompare(b.repository),
    )
    .slice(0, WORKFLOW_LIMIT);
}

/** The workspace's jobs on one provider in the window. */
export async function providerReport(
  db: Db,
  workspaceId: string,
  provider: string,
  window: Window,
  now = Date.now(),
): Promise<ProviderReport> {
  // Only for the provider's list prices, which no reported shape changes.
  const [book, files, workspaceBook] = await Promise.all([
    loadPriceBook(db, now),
    loadStoredPriceFiles(db, now),
    loadWorkspacePriceBook(db, { workspaceId }, now),
  ]);
  // One after another, so webhooks get in between.
  const rows = await providerRows(db, workspaceId, window);
  const workflows = await busiestWorkflows(db, workspaceId, provider, window);
  const groups = runnerGroups(
    workspaceBook,
    rows.filter((row) => row.ranOn.provider === provider),
    now,
  );
  return {
    provider,
    days: windowDays(window),
    pricesChecked: PRICES_CHECKED,
    ...totalOf(groups),
    runners: runnersOf(groups),
    workflows,
    prices: providerPrices(book, files, provider),
  };
}

/** Which provider a job_timing group's labels ran on, parsing each label set once. */
export function labelProviders() {
  const seen = new Map<string, string>();
  return (labels: string, runnerGroupName: string | null) => {
    const pair = `${labels}\u001f${runnerGroupName}`;
    let provider = seen.get(pair);
    if (provider === undefined) {
      const env = environmentFor(JSON.parse(labels) as string[], runnerGroupName, null);
      provider = providerOfEnvironment(env.key, isCatalogProvider);
      seen.set(pair, provider);
    }
    return provider;
  };
}

// Each provider's billed minutes a bar at a time. An hour goes in the bar it starts in.
function minuteChart(window: Window, buckets: Buckets) {
  const bars: ShareBucket[] = bucketStarts(window, buckets).map((start) => ({
    start,
    minutes: {},
  }));
  const barOf = barReader(bars.length, buckets);
  return {
    add(at: number, provider: string, billed: number) {
      const { minutes } = bars[barOf(at)]!;
      minutes[provider] = (minutes[provider] ?? 0) + billed;
    },
    finish() {
      for (const { minutes } of bars)
        for (const provider of Object.keys(minutes)) minutes[provider] = tenths(minutes[provider]!);
      return bars;
    },
  };
}

type RunnerMinutes = Pick<Group, "provider" | "jobs" | "billedMinutes">;

/** The Providers chart needs only this window's minutes, without prices, timings or a prior window. */
export async function providerMinutes(
  db: Db,
  installationId: number,
  window: Window,
  buckets: Buckets | null,
): Promise<ProviderMinutes> {
  const rows = await settledJobRollup(db, installationId, window, undefined, [
    "runner",
    "labels",
    "runnerGroupName",
    "jobs",
    "runMs",
    "roundedMinutes",
    "ran",
  ]);
  const chart = buckets ? minuteChart(window, buckets) : undefined;
  const runners = new Map<string, RunnerMinutes>();
  const runnerOf = rowRunners();
  const billedOn = billedMinutesReader();
  for (const row of rows) {
    if (row.ran !== 1) continue;
    const { provider, runnerGroupName, env } = runnerOf(row);
    if (provider === "machine") continue;
    const billed = billedOn(row.labels, runnerGroupName, row.runMs, row.roundedMinutes);
    chart?.add(row.at, provider, billed);
    // Sum by runner first, exactly as runnerGroups does, to round fractional minutes the same way.
    const runner = runners.get(env.key) ?? { provider, jobs: 0, billedMinutes: 0 };
    runner.jobs += row.jobs;
    runner.billedMinutes += billed;
    runners.set(env.key, runner);
  }
  const totals = new Map<string, RunnerMinutes>();
  for (const { provider, jobs, billedMinutes } of runners.values()) {
    const total = totals.get(provider) ?? { provider, jobs: 0, billedMinutes: 0 };
    total.jobs += jobs;
    total.billedMinutes += billedMinutes;
    totals.set(provider, total);
  }
  return {
    pricesChecked: PRICES_CHECKED,
    providers: [...totals.values()].sort(busiestFirst).map(({ provider, billedMinutes }) => ({
      provider,
      billedMinutes: tenths(billedMinutes),
    })),
    bucketMs: buckets?.bucketMs ?? 0,
    buckets: chart?.finish() ?? [],
  };
}

// Ties go by name, or they'd follow the order the rows were read in.
const busiestFirst = (a: RunnerMinutes, b: RunnerMinutes) =>
  b.jobs - a.jobs || a.provider.localeCompare(b.provider);

/** Which of a chart's `count` bars a time falls in. */
export const barReader =
  (count: number, { bucketMs, origin }: Buckets) =>
  (at: number) =>
    Math.min(count - 1, Math.max(0, Math.floor((at - origin) / bucketMs)));

/**
 * Every provider the workspace's jobs ran on in the window, busiest first, and with `buckets`
 * each one's billed minutes a bar at a time and over the window before.
 */
export async function providersOverview(
  db: Db,
  workspaceId: string,
  window: ReportWindow,
  buckets: Buckets | null,
  now = Date.now(),
): Promise<ProvidersOverview> {
  const book = await loadWorkspacePriceBook(db, { workspaceId }, now);
  const rows = await providerRows(db, workspaceId, window);
  const prior =
    buckets && hasTrend(window, now)
      ? Map.groupBy(
          runnerGroups(book, await providerRows(db, workspaceId, window.prior), now),
          (group) => group.provider,
        )
      : null;
  const chart = buckets ? minuteChart(window, buckets) : undefined;
  const byProvider = Map.groupBy(runnerGroups(book, rows, now, chart), (group) => group.provider);
  const providers = [...byProvider].map(([provider, groups]) => ({
    provider,
    ...totalOf(groups),
    runners: runnersOf(groups),
    priorBilledMinutes: prior && totalOf(prior.get(provider) ?? []).billedMinutes,
  }));
  providers.sort(busiestFirst);
  return {
    days: windowDays(window),
    pricesChecked: PRICES_CHECKED,
    providers,
    bucketMs: buckets?.bucketMs ?? 0,
    buckets: chart?.finish() ?? [],
  };
}
