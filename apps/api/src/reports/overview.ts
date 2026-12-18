// The Overview page (GET /api/overview): a range of a workspace's CI at a glance. Its jobs, failures,
// job and queue times and spend a bar at a time, what the same jobs would have cost on GitHub-hosted
// runners, which providers ran them, and the jobs that cost the most.
//
// Spend is each job's stored cost (src/ingest/job-cost.ts). A job with none, such as one the run
// history import read (src/ingest/run-history.ts), is priced here at its runner's rate, as the
// Providers page prices it.
//
// Database cost: two statements over one range of job_timing_installation_idx, three with a trend.
// One groups by bar and runner, the other by job and runner, with each group's run and queue times
// concatenated so the percentiles are exact, as provider-trends.ts does.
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
import { sql } from "drizzle-orm";
import { type Db, schema } from "../db/index.ts";
import { loadWorkspacePriceBook } from "../providers/prices/prices.ts";
import { environmentFor } from "./environments.ts";
import {
  BILLED_MINUTES,
  DURATION_MS,
  FAILED,
  matrixName,
  OK,
  WAIT_MS,
  windowWhere,
} from "./job-sql.ts";
import { quantile } from "./job-times.ts";
import { labelProviders, minuteRate, PUBLIC } from "./provider-report.ts";
import { jobOs, pricePeriods } from "./runner-rates.ts";
import {
  type Buckets,
  bucketStarts,
  hasTrend,
  type ReportWindow,
  type Window,
  windowDays,
} from "./report-window.ts";

const table = schema.jobTiming;
const repo = schema.githubRepository;

/** The jobs that cost the most, at most this many. */
export const TOP_JOBS = 5;
const MICROS = 1_000_000;

/** One runner's jobs in a group: the columns its cost and its GitHub comparison read. */
interface RunnerRow {
  labels: string;
  runner_group_name: string | null;
  on_machine: number;
  provider: string | null;
  public: number;
  jobs: number;
  minutes: number;
  cost_micros: number | null;
  /** The billed minutes of jobs with no stored cost. */
  unpriced_minutes: number;
}

interface BucketRow extends RunnerRow {
  bucket: number;
  failed: number;
  runs: string | null;
  waits: string | null;
}

interface JobRow extends RunnerRow {
  period: number;
  repository: string;
  workflow: string | null;
  name: string;
  run_ms: number;
}

const numbers = (list: string | null) => (list ? list.split(",").map(Number) : []);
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
    const provider = row.on_machine
      ? "machine"
      : (row.provider ?? providerOf(row.labels, row.runner_group_name));
    const isPrivate = row.public ? false : null;
    const rate =
      provider === "machine" ? 0 : minuteRate(book, labels, row.runner_group_name, isPrivate, at);
    const cost = Number(row.cost_micros ?? 0) / MICROS + Number(row.unpriced_minutes) * rate;
    const base = { provider, cost, github: null, system: null };
    if (provider === "machine") return { ...base, skipped: "machine" };

    const env = environmentFor(labels, row.runner_group_name, null);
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
    return { ...base, github: Number(row.minutes) * githubRate, system, skipped: null };
  };
}

/** A bar's or the range's sums, before percentiles. */
interface Sums {
  jobs: number;
  failed: number;
  minutes: number;
  cost: number;
  compared: number | null;
  github: number | null;
  runs: number[];
  waits: number[];
}

const emptySums = (): Sums => ({
  jobs: 0,
  failed: 0,
  minutes: 0,
  cost: 0,
  compared: null,
  github: null,
  runs: [],
  waits: [],
});

function add(sums: Sums, row: BucketRow, priced: Priced) {
  sums.jobs += Number(row.jobs);
  sums.failed += Number(row.failed);
  sums.minutes += Number(row.minutes);
  sums.cost += priced.cost;
  if (priced.github !== null) {
    sums.compared = (sums.compared ?? 0) + priced.cost;
    sums.github = (sums.github ?? 0) + priced.github;
  }
  for (const value of numbers(row.runs)) sums.runs.push(value);
  for (const value of numbers(row.waits)) sums.waits.push(value);
}

function totalsOf(sums: Sums): OverviewTotals {
  const runs = sums.runs.toSorted((a, b) => a - b);
  const waits = sums.waits.filter((wait) => wait >= 0).toSorted((a, b) => a - b);
  return {
    jobs: sums.jobs,
    failed: sums.failed,
    runP50Ms: quantile(runs, 0.5),
    runP90Ms: quantile(runs, 0.9),
    waitP50Ms: quantile(waits, 0.5),
    waitP90Ms: quantile(waits, 0.9),
    minutes: sums.minutes,
    cost: usd(sums.cost),
    comparedCost: sums.compared === null ? null : usd(sums.compared),
    githubCost: sums.github === null ? null : usd(sums.github),
  };
}

// The runner columns both statements group by, and their sums.
const RUNNER_COLUMNS = sql`${table.labels} as labels, ${table.runnerGroupName} as runner_group_name,
  ${table.machineId} is not null as on_machine, ${table.provider} as provider, ${PUBLIC} as public,
  count(*) as jobs, sum(${BILLED_MINUTES}) as minutes, sum(${table.costMicros}) as cost_micros,
  sum(case when ${table.costMicros} is null then ${BILLED_MINUTES} else 0 end) as unpriced_minutes`;
const RUNNER_GROUPING = sql`${table.labels}, ${table.runnerGroupName}, ${table.machineId} is not null,
  ${table.provider}, ${PUBLIC}`;

/** `window`'s jobs a bar at a time, by runner. */
function bucketRows(db: Db, workspaceId: string, window: Window, { bucketMs, origin }: Buckets) {
  return db.all<BucketRow>(sql`
    select cast((${table.completedAt} - ${origin}) / ${bucketMs} as integer) as bucket,
      ${RUNNER_COLUMNS}, sum(${FAILED}) as failed,
      group_concat(case when ${OK} then ${DURATION_MS} end) as runs,
      group_concat(${WAIT_MS}) as waits
    from ${table} left join ${repo} on ${repo.id} = ${table.repositoryId}
    where ${windowWhere(workspaceId, new Date(window.from), window.to)}
    group by 1, ${RUNNER_GROUPING}`);
}

/** The window's totals, for the trend: the same sums with one bar. */
async function windowTotals(db: Db, workspaceId: string, window: Window, book: PriceBook) {
  const rows = await bucketRows(db, workspaceId, window, {
    origin: window.from,
    bucketMs: window.to - window.from + 1,
  });
  const price = pricer(book);
  const sums = emptySums();
  for (const row of rows) add(sums, row, price(row, window.from));
  return totalsOf(sums);
}

export async function overviewReport(
  db: Db,
  workspaceId: string,
  window: ReportWindow,
  buckets: Buckets,
  now = Date.now(),
): Promise<OverviewReport> {
  const book = await loadWorkspacePriceBook(db, { workspaceId }, now);
  const prices = pricePeriods(book, table.completedAt, window.from, window.to);
  const [rows, jobRows, prior] = await Promise.all([
    bucketRows(db, workspaceId, window, buckets),
    db.all<JobRow>(sql`
      select ${prices.period} as period, ${table.repositoryFullName} as repository,
        ${table.workflowName} as workflow, ${table.name} as name, ${RUNNER_COLUMNS},
        sum(${DURATION_MS}) as run_ms
      from ${table} left join ${repo} on ${repo.id} = ${table.repositoryId}
      where ${windowWhere(workspaceId, new Date(window.from), window.to)}
      group by ${sql.join([...prices.groupBy, table.repositoryFullName, table.workflowName, table.name], sql`, `)},
        ${RUNNER_GROUPING}`),
    hasTrend(window, now) ? windowTotals(db, workspaceId, window.prior, book) : null,
  ]);

  const starts = bucketStarts(window, buckets);
  const bars = starts.map(emptySums);
  const total = emptySums();
  const price = pricer(book);
  const providers = new Map<string, OverviewProvider>();
  const systems = new Map<RunnerPlatform, OverviewComparison["systems"][number]>();
  const skipped = new Map<OverviewSkipReason, OverviewComparison["skipped"][number]>();
  for (const row of rows) {
    const i = Math.min(starts.length - 1, Math.max(0, Number(row.bucket)));
    // Priced at the bar's start: a price change inside a day moves a day's jobs, at most.
    const priced = price(row, starts[i]!);
    add(bars[i]!, row, priced);
    add(total, row, priced);
    const jobs = Number(row.jobs);
    const provider = providers.get(priced.provider) ?? {
      provider: priced.provider,
      jobs: 0,
      minutes: 0,
      cost: 0,
    };
    provider.jobs += jobs;
    provider.minutes += Number(row.minutes);
    provider.cost += priced.cost;
    providers.set(priced.provider, provider);
    if (priced.skipped) {
      const reason = priced.skipped;
      const skip = skipped.get(reason) ?? { reason, jobs: 0, cost: 0 };
      skip.jobs += jobs;
      skip.cost += priced.cost;
      skipped.set(reason, skip);
    } else if (priced.system && priced.github !== null) {
      const system = systems.get(priced.system) ?? {
        system: priced.system,
        jobs: 0,
        cost: 0,
        githubCost: 0,
      };
      system.jobs += jobs;
      system.cost += priced.cost;
      system.githubCost += priced.github;
      systems.set(priced.system, system);
    }
  }

  const byJob = new Map<string, OverviewJob & { runMs: number }>();
  for (const row of jobRows) {
    const priced = price(row, prices.at(Number(row.period)));
    const job = matrixName(row.name) ?? row.name;
    const key = JSON.stringify([row.repository, row.workflow, job]);
    const entry = byJob.get(key) ?? {
      repository: row.repository,
      workflow: row.workflow ?? "",
      job,
      runs: 0,
      avgMs: 0,
      cost: 0,
      runMs: 0,
    };
    entry.runs += Number(row.jobs);
    entry.runMs += Number(row.run_ms);
    entry.cost += priced.cost;
    byJob.set(key, entry);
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
