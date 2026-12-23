// What each routed job should take and cost on every step of a runner order, and what the same order
// with another provider first would have saved, for the Router page. Display only: nothing here
// changes where a job goes.
//
// A job's time on a runner is its own median there once FEW_RUNS runs back it. Without them it's
// the job's median on another runner, scaled by how the two compare on the jobs both ran
// (versusBaseline). Failing both, a runner with as many vCPUs is taken to be as fast, which is a
// guess, so nothing is added up from it. The runner a step gives a job comes from the labels of the
// job's latest pick, or from where it ran when the pick doesn't say. A matrix's legs are jobs of
// their own, since each can be longer or ask for another runner than the rest. Prices are today's list prices, as the job's cost is worked out
// (src/ingest/job-cost.ts).
//
// Savings are orderAlternatives' (@relayrunner/api-types), over the runs that went to the runner a step's estimate is for: a run on
// one the job no longer asks for has another price.
//
// Database cost: a range of job_timing_installation_idx, each job looking up its pick by
// route_decision_pick_idx (as router-flow.ts), then the latest picks by primary key. The range is
// read a day at a time, so no statement holds up D1 for long, and a day that's over is kept for
// DAY_MS. What they add up to is kept for HISTORY_MS. Only repos the Router placed jobs in are read,
// so a workspace that routed nothing reads a row per repo. Measured on D1 for a workspace with
// 230,000 such jobs in the window: 6.5 seconds over the 30 days, 0.7 for the longest.
import {
  type AutoJobRow,
  type JobEstimate,
  type JobEstimates,
  orderAlternatives,
  type PlacedRuns,
  type Stat,
  type StepEstimate,
} from "@relayrunner/api-types";
import {
  DEFAULT_AUTO_SIZE,
  githubPublicVcpus,
  isProviderLabel,
  labelOfEnvironment,
  type PriceBook,
  providerOfEnvironment,
  type RunnerPlatform,
  runnerPlatform,
  SKIPS_PERSONAL_ACCOUNTS,
  SKIPS_PUBLIC_REPOS,
} from "@relayrunner/providers";
import {
  isLeaseProvider,
  isSandboxProvider,
  SANDBOX_PROVIDER_IDS,
  sandboxCpus,
  sandboxLabel,
  type SandboxProviderId,
  sandboxOfLabels,
} from "@relayrunner/providers/sandbox";
import {
  activeKeys,
  AUTO,
  relayInputs,
  type RelayInputs,
  relayJobFor,
  RUNNER_KEYS,
  type RunnerKey,
} from "@relayrunner/runner-order";
import { and, eq, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";
import { type Db, schema } from "../db/index.ts";
import { isCatalogProvider } from "../providers/catalog/provider-catalog.ts";
import { loadWorkspacePriceBook } from "../providers/prices/prices.ts";
import { cached } from "../report-cache.ts";
import { listAutoJobs } from "../routing/auto-jobs.ts";
import { isBatchPick } from "../routing/retries.ts";
import { listRepoRunnerOrders, type ResolvedRunnerOrder } from "../routing/runner-orders.ts";
import { DAY_MS, HOUR_MS, utcDay } from "../time.ts";
import { environmentFor } from "./environments.ts";
import { inWorkspace, jobRoutingPick, matrixName, OK, windowWhere } from "./job-sql.ts";
import {
  addBucket,
  type Bucket,
  bucketOf,
  type Buckets,
  FEW_RUNS,
  MIN_SHARED_JOBS,
  quantile,
  statOf,
  statsOf,
  versusBaseline,
} from "./job-times.ts";
import { jobPerMinute, PUBLIC } from "./provider-report.ts";
import { billedMinutes, freeInPublicRepos, GITHUB_HOSTED_GROUP } from "./runner-rates.ts";

const timing = schema.jobTiming;
const decision = schema.routeDecision;
const repo = schema.githubRepository;
const installation = schema.githubInstallation;

/** How many days of runs, today's included, the estimates and savings are worked out from. */
export const ESTIMATE_DAYS = 30;
// How long the runs read for them are kept. Half an hour more or less doesn't move a month's medians.
const HISTORY_MS = 30 * 60_000;
// The most jobs to answer, busiest first. A matrix can have hundreds of legs.
const MAX_JOBS = 100;
// A job whose runs are usually further than this from its median, as a share of it, has no usual time.
const MAX_SPREAD = 0.5;
// What every job on a machine counts as asking for. All machines are one runner here, since the
// Router picks whichever is free, and a machine's one-time label (`rr-<id>`) says nothing more.
const MACHINE_LABELS = ["self-hosted"];

// `macos-15-intel`, `macos-15-large`, `macos-latest-xlarge`.
const MAC_VARIANT = /^macos-.+-(intel|large|xlarge)$/i;
// Why a walk passes a step on before it looks at what the job asked for (decideRoute).
const BEFORE_INPUTS = ["usage_limit", "turned_off", "method_disabled"];

/** A runner a job ran on: its environment, or `machine` for every self-hosted runner. */
interface Lane {
  /** What a job there asked for, and the runner group it got: they price it. */
  labels: string[];
  group: string | null;
  label: string;
  provider: string;
  vcpus: number | null;
  platform: RunnerPlatform | null;
  /** A runner paid from the balance: made for one job, at a price of its own. */
  leased?: true;
}

type KeyedLane = Lane & { key: string };

interface LaneTime {
  runs: number;
  ms: number;
  varies: boolean;
}

export interface JobHistory {
  repositoryId: number;
  repository: string;
  isPublic: boolean;
  /** Whether the repo belongs to a person's account rather than an organization's. */
  isPersonal: boolean;
  workflow: string | null;
  /** One leg's, for a matrix. */
  name: string;
  /** Its times by lane, from successful runs. */
  times: Record<string, LaneTime>;
  /** Runs the Router placed: where, and the providers it had passed over by then. */
  placed: (PlacedRuns & { lane: string })[];
  /** What its latest pick asked for, or null when the Router never placed it. */
  inputs: RelayInputs | null;
  /** The providers `inputs` can't tell about, so only the job's own runs there do. */
  unsure: RunnerKey[];
  /** The router config that pick asked for. */
  router: string | null;
}

export interface History {
  lanes: Record<string, Lane>;
  /** How long jobs take on one lane against another, `ratios[on][from]`, where enough ran on both. */
  ratios: Record<string, Record<string, { ratio: number; sharedJobs: number }>>;
  jobs: JobHistory[];
}

/** The lane a job with these labels runs in, and what it is. */
function laneOf(labels: string[], group: string | null, isPublic: boolean): KeyedLane {
  const env = environmentFor(labels, group, null);
  const provider = providerOfEnvironment(env.key, isCatalogProvider);
  const lane = { key: env.key, labels, group, label: env.label, provider };
  if (provider === "machine")
    return { ...lane, key: provider, label: "Self-hosted", vcpus: null, platform: null };
  const vcpus = env.size?.vcpus ?? null;
  const oneJob = sandboxOfLabels(labels);
  // Runners made for one job are all Linux on x64.
  if (oneJob)
    return {
      ...lane,
      vcpus,
      platform: "linux",
      ...(isLeaseProvider(oneJob.provider) && { leased: true }),
    };
  const platform = runnerPlatform(provider, labelOfEnvironment(env.key));
  // Every macOS image is one environment, but Intel and the larger sizes are other machines.
  const mac = provider === "github" ? labels.find((each) => MAC_VARIANT.test(each)) : undefined;
  if (mac) {
    const [, variant] = MAC_VARIANT.exec(mac)!;
    const key = `${env.key}:${variant!.toLowerCase()}`;
    return { ...lane, key, label: mac.toLowerCase(), vcpus: null, platform };
  }
  // GitHub's standard runners are bigger in public repos, so they're another runner there.
  const bigger =
    isPublic && provider === "github" && platform && vcpus !== 1 && freeInPublicRepos(labels, group)
      ? githubPublicVcpus(platform)
      : null;
  if (bigger) return { ...lane, key: `${env.key}:public`, vcpus: bigger, platform };
  return { ...lane, vcpus, platform };
}

interface Row {
  repository_id: number;
  repository: string;
  public: number;
  workflow_name: string | null;
  name: string;
  lane_labels: string;
  lane_group: string | null;
  step: string | null;
  /** The keys of the steps passed over, comma separated. */
  passed: string | null;
  pick: number | null;
  runs: number;
  successes: number;
  samples: string | null;
}

/** The jobs of `repositoryIds` in the window, by where they ran and how the Router placed them. */
export const historyQuery = (
  workspaceId: string,
  repositoryIds: number[],
  since: Date,
  until?: number,
) => sql`
  with jobs as (
    select ${timing.repositoryId} as repository_id, ${timing.repositoryFullName} as repository,
      ${PUBLIC} as public, ${timing.workflowName} as workflow_name, ${timing.name} as name,
      ${timing.labels} as labels, ${timing.runnerGroupName} as runner_group_name,
      ${timing.machineId} as machine_id, ${OK} as ok, ${timing.completedAt} as completed_at,
      ${timing.completedAt} - ${timing.startedAt} as run_ms, ${jobRoutingPick} as pick
    from ${timing} left join ${repo} on ${repo.id} = ${timing.repositoryId}
    where ${windowWhere(workspaceId, since, until)}
      and ${timing.repositoryId} in (select value from json_each(${JSON.stringify(repositoryIds)}))
  ), placed as (
    select jobs.*, ${decision.id} as pick_id, ${decision.step} as step,
      (select group_concat(json_extract(skip.value, '$.key'))
        from json_each(${decision.skipped}) as skip) as passed,
      -- One group for all machines: each job there has a label of its own.
      jobs.machine_id is not null or coalesce(${decision.step} = 'machine', 0) as on_machine
    from jobs left join ${decision} on ${decision.id} = jobs.pick
  )
  select repository_id, min(repository) as repository, public, workflow_name, name,
    case when on_machine then ${JSON.stringify(MACHINE_LABELS)} else labels end as lane_labels,
    case when on_machine then null else runner_group_name end as lane_group,
    step, passed, max(pick_id) as pick, count(*) as runs, sum(ok) as successes,
    group_concat(case when ok then completed_at || ':' || run_ms || ':' end) as samples
  from placed
  group by repository_id, public, workflow_name, name, lane_labels, lane_group, step, passed`;

/** What an estimate needs from the history besides the job itself. */
type Estimable = Pick<History, "lanes" | "ratios">;

/** Whether a job's runs are usually nowhere near their median. */
function isUneven({ samples }: Bucket, medianMs: number) {
  const off = samples.map(({ runMs }) => Math.abs(runMs - medianMs)).sort((a, b) => a - b);
  return samples.length >= FEW_RUNS && (quantile(off, 0.5) ?? 0) > medianMs * MAX_SPREAD;
}

/** A job as its rows are added up. */
interface Collected {
  job: JobHistory;
  buckets: Buckets;
  pick: number;
}

/**
 * The workspace's repos with a pick, read from route_decision_pick_idx alone: a row per repo, however
 * many picks each has. Most of a busy workspace's jobs can be in repos it doesn't route.
 */
export async function routedRepositories(db: Db, workspaceId: string) {
  const rows = await db
    .select({ id: repo.id })
    .from(repo)
    .where(
      and(
        inWorkspace(workspaceId, repo.installationId),
        sql`exists (select 1 from ${decision} where ${decision.repositoryId} = ${repo.id})`,
      ),
    )
    .orderBy(repo.id);
  return rows.map(({ id }) => id);
}

/** The rows of one UTC day, kept for a day once it's over (and its last jobs are in). */
const readDay = (db: Db, workspaceId: string, repositoryIds: number[], day: number, now: number) =>
  cached(
    JSON.stringify(["job-estimates-day", workspaceId, repositoryIds, day]),
    now > day + DAY_MS + HOUR_MS ? DAY_MS : HISTORY_MS,
    () => db.all<Row>(historyQuery(workspaceId, repositoryIds, new Date(day), day + DAY_MS)),
  );

async function readHistory(db: Db, workspaceId: string, now: number): Promise<History> {
  const today = utcDay(now);
  const since = today - (ESTIMATE_DAYS - 1) * DAY_MS;
  const repositoryIds = await routedRepositories(db, workspaceId);
  if (repositoryIds.length === 0) return { lanes: {}, ratios: {}, jobs: [] };
  const rows: Row[] = [];
  for (let day = since; day <= today; day += DAY_MS)
    rows.push(...(await readDay(db, workspaceId, repositoryIds, day, now)));

  const lanes: Record<string, Lane> = {};
  const jobs = new Map<string, Collected>();
  for (const row of rows) {
    const isPublic = Boolean(Number(row.public));
    const { key: lane, ...runner } = laneOf(
      JSON.parse(row.lane_labels) as string[],
      row.lane_group,
      isPublic,
    );
    lanes[lane] ??= runner;
    const id = `${row.repository_id}\u001f${row.workflow_name ?? ""}\u001f${row.name}`;
    const entry: Collected = jobs.get(id) ?? {
      job: {
        repositoryId: Number(row.repository_id),
        repository: row.repository,
        isPublic,
        isPersonal: false,
        workflow: row.workflow_name,
        name: row.name,
        times: {},
        placed: [],
        inputs: null,
        unsure: [],
        router: null,
      },
      buckets: new Map(),
      pick: 0,
    };
    jobs.set(id, entry);
    // The days come oldest first, so this ends up as the repo is now.
    entry.job.isPublic = isPublic;
    addBucket(entry.buckets, lane, bucketOf(row));
    if (row.step === null || row.pick === null) continue;
    entry.pick = Math.max(entry.pick, Number(row.pick));
    const passed = row.passed?.split(",") ?? [];
    const { placed } = entry.job;
    // Each day has rows of its own.
    const same = placed.find(
      (each) => each.step === row.step && each.lane === lane && `${each.passed}` === `${passed}`,
    );
    if (same) same.runs += Number(row.runs);
    else placed.push({ step: row.step, lane, passed, runs: Number(row.runs) });
  }

  const ratios = compareLanes([...jobs.values()].map(({ buckets }) => statsOf(buckets)));
  // Jobs of one run often share a pick (see latestPicks).
  const picks = await latestPicks(db, [
    ...new Set([...jobs.values()].map(({ pick }) => pick).filter((pick) => pick > 0)),
  ]);
  for (const { job, buckets, pick } of jobs.values()) {
    for (const [lane, bucket] of buckets) {
      const { samples, medianMs } = statOf(bucket);
      if (medianMs !== null)
        job.times[lane] = { runs: samples, ms: medianMs, varies: isUneven(bucket, medianMs) };
    }
    Object.assign(job, picks.get(pick));
  }
  // Only jobs the Router placed are shown. The rest have done their part in the ratios.
  return { lanes, ratios, jobs: [...jobs.values()].map(({ job }) => job).filter(isPlaced) };
}

const isPlaced = (job: JobHistory) => job.inputs !== null;

/** How the runners compare on the jobs both ran, for each pair with enough of them. */
function compareLanes(jobs: Record<string, Stat>[]) {
  // Most of a workspace's runners can be one-offs, such as a label made for each run. Only the ones
  // enough jobs ran on often can compare, which keeps the pairs few.
  const often = new Map<string, number>();
  for (const job of jobs)
    for (const [lane, { samples }] of Object.entries(job))
      if (samples >= FEW_RUNS) often.set(lane, (often.get(lane) ?? 0) + 1);
  const lanes = [...often].flatMap(([lane, count]) => (count >= MIN_SHARED_JOBS ? [lane] : []));
  const ratios: History["ratios"] = {};
  for (const on of lanes)
    for (const from of lanes) {
      const versus = on === from ? null : versusBaseline(jobs, on, from);
      if (versus) (ratios[on] ??= {})[from] = versus;
    }
  return ratios;
}

/**
 * What the jobs of each pick asked for, by the pick's id. A job is matched to its pick by the runner
 * it got (jobRoutingPick), so when several relays of a run got the same one, any of them could be the
 * job's: what they don't agree on is left `unsure`, and a job they'd send down different orders is
 * left out. One bound value, however many picks there are.
 */
async function latestPicks(db: Db, ids: number[]) {
  const picks = new Map<number, Pick<JobHistory, "inputs" | "unsure" | "router" | "isPersonal">>();
  if (ids.length === 0) return picks;
  const twin = alias(decision, "twin");
  const rows = await db
    .select({
      id: decision.id,
      step: twin.step,
      router: twin.router,
      skipped: twin.skipped,
      machine: twin.machine,
      github: twin.github,
      hosted: twin.hosted,
      pickJobId: twin.pickJobId,
      accountType: installation.accountType,
    })
    .from(decision)
    .innerJoin(
      twin,
      and(
        eq(twin.repositoryId, decision.repositoryId),
        eq(twin.runId, decision.runId),
        eq(twin.runAttempt, decision.runAttempt),
        sql`lower(${twin.runner}) = lower(${decision.runner})`,
      ),
    )
    .leftJoin(repo, eq(repo.id, decision.repositoryId))
    .leftJoin(installation, eq(installation.id, repo.installationId))
    .where(sql`${decision.id} in (select value from json_each(${JSON.stringify(ids)}))`);
  for (const row of rows) {
    const inputs = relayInputs({ machine: row.machine, github: row.github, ...row.hosted });
    // A relay that routes several jobs never sends them to a machine.
    if (isBatchPick(row)) inputs.machine = [];
    const unsure: RunnerKey[] = [];
    // Picks don't keep these providers' inputs, but the walk says whether it could use one.
    for (const key of SANDBOX_PROVIDER_IDS) {
      const skip = row.skipped.find((each) => each.key === key);
      if (row.step !== key && (!skip || BEFORE_INPUTS.includes(skip.reason))) unsure.push(key);
      else if (skip?.reason !== "not_configured") inputs[key] = [AUTO];
    }
    const seen = picks.get(row.id);
    if (!seen) {
      const isPersonal = row.accountType === "User";
      picks.set(row.id, { inputs, unsure, router: row.router, isPersonal });
    } else if (seen.router !== row.router) seen.inputs = null;
    else if (seen.inputs) {
      const { inputs: others } = seen;
      const differ = RUNNER_KEYS.filter((key) => `${others[key]}` !== `${inputs[key]}`);
      seen.unsure = [...new Set([...seen.unsure, ...unsure, ...differ])];
    }
  }
  return picks;
}

/**
 * The runner `key` gives a job, or null when the Router would pass the job on whatever the moment:
 * the same rules as decideRoute's (src/routing/routing.ts), without the ones that change from run to
 * run, such as caps and room.
 */
function runnerOn(
  lanes: History["lanes"],
  job: JobHistory,
  key: RunnerKey,
  size: number | null,
): KeyedLane | null {
  const { isPublic, times } = job;
  // The provider's runner the job ran on most, among the ones that fit.
  const ranOn = (fits: (lane: Lane) => boolean = () => true): KeyedLane | null => {
    const [lane] = Object.keys(times)
      .filter((each) => lanes[each]?.provider === key && fits(lanes[each]))
      .sort((a, b) => times[b]!.runs - times[a]!.runs);
    return lane ? { key: lane, ...lanes[lane]! } : null;
  };
  if (job.unsure.includes(key)) return ranOn();
  const labels = job.inputs?.[key] ?? [];
  if (key === "machine")
    return labels.length === 0 || isPublic ? null : laneOf(MACHINE_LABELS, null, isPublic);
  if (isSandboxProvider(key)) {
    if (labels.length === 0 || isPublic) return null;
    return ranOn() ?? sandboxFor(job, key, size);
  }

  const [label] = labels;
  // `auto` left as it is: the provider has no runner of the job's size.
  const named = labels.length === 1 && label !== undefined && label !== AUTO;
  if (key === "github") {
    if (!named) return null;
    const hosted = laneOf(labels, GITHUB_HOSTED_GROUP, isPublic);
    // A larger runner can be in a group of the organization's own.
    const grouped = laneOf(labels, null, isPublic);
    return !times[hosted.key] && times[grouped.key] ? grouped : hosted;
  }
  const wanted = named && isProviderLabel(key, label) ? laneOf(labels, null, isPublic) : null;
  if (wanted && times[wanted.key]) return wanted;
  // Paid from the balance, whether or not the job names a label there.
  const leased = ranOn((lane) => lane.leased === true);
  if (leased) return leased;
  // A few providers take public repos only from accounts that ask them to: one that ran the job,
  // above, does.
  const skips = (providers: readonly string[]) => providers.includes(key);
  if ((isPublic && skips(SKIPS_PUBLIC_REPOS)) || (job.isPersonal && skips(SKIPS_PERSONAL_ACCOUNTS)))
    return null;
  return wanted;
}

/**
 * The sandbox the Router would make for a job: its size on the Router page, or without one the size
 * of its other runners.
 */
function sandboxFor({ inputs, isPublic }: JobHistory, key: SandboxProviderId, size: number | null) {
  const others = Object.entries(inputs ?? {})
    .filter(([on, each]) => on !== "machine" && each.length === 1 && each[0] !== AUTO)
    .map(([on, each]) => laneOf(each, on === "github" ? GITHUB_HOSTED_GROUP : null, isPublic));
  if (others.some(({ platform }) => platform !== null && platform !== "linux")) return null;
  const cpus = sandboxCpus(key, size ?? others.find(({ vcpus }) => vcpus)?.vcpus ?? undefined);
  return cpus === null ? null : laneOf([sandboxLabel(key, cpus, "estimate")], null, isPublic);
}

/** What `job` should take and cost on `runner`. */
function estimate(
  { lanes, ratios }: Estimable,
  job: JobHistory,
  { key: lane, ...runner }: KeyedLane,
  book: PriceBook,
  now: number,
): StepEstimate {
  const { labels, group, provider } = runner;
  // A leased runner's price is set when it's leased, so there's no list price to go by.
  const rate = runner.leased
    ? null
    : jobPerMinute(
        book,
        provider,
        environmentFor(labels, group, null),
        labels,
        group,
        now,
        job.isPublic,
      );
  const at = (
    time: LaneTime,
    basis: Pick<StepEstimate, "basis" | "from" | "sharedJobs">,
    ratio = 1,
  ): StepEstimate => {
    const ms = Math.round(time.ms * ratio);
    return {
      runner: runner.label,
      ms,
      usd: rate === null ? null : billedMinutes(ms) * rate,
      runs: time.runs,
      ...basis,
      ...(time.varies && { varies: true }),
    };
  };

  const own = job.times[lane];
  if (own && own.runs >= FEW_RUNS) return at(own, { basis: "runs" });

  const elsewhere = Object.entries(job.times)
    .filter(([from, time]) => from !== lane && time.runs >= FEW_RUNS)
    .sort(([, a], [, b]) => b.runs - a.runs);
  for (const [from, time] of elsewhere) {
    const versus = ratios[lane]?.[from];
    if (!versus) continue;
    const { ratio, sharedJobs } = versus;
    return at(time, { basis: "speed", from: lanes[from]!.label, sharedJobs }, ratio);
  }
  if (own) return at(own, { basis: "few" });
  const same = elsewhere.find(([from]) => {
    const { vcpus, platform } = lanes[from]!;
    return vcpus && platform && vcpus === runner.vcpus && platform === runner.platform;
  });
  if (same) return at(same[1], { basis: "size", from: lanes[same[0]]!.label });
  return { runner: runner.label, ms: null, usd: rate === 0 ? 0 : null, basis: "none", runs: 0 };
}

/** What the Router page sets for the workspace's `auto` jobs, and the size of one it sets none for. */
interface AutoSettings {
  size: number;
  jobs: AutoJobRow[];
}

/**
 * What the Router page sets for a job, or null for one whose relay names its runners. Goes by today's
 * setting, and by the job's name: one with a `name:` in its workflow isn't recognized.
 */
function settingOf(job: JobHistory, autoJobs: AutoJobRow[]) {
  const relay = relayJobFor(matrixName(job.name) ?? job.name);
  const setting = autoJobs.find(
    (auto) =>
      auto.pinned === null &&
      auto.repositoryId === job.repositoryId &&
      auto.workflow === job.workflow &&
      auto.relayJob === relay,
  );
  return setting ?? null;
}

/** Estimates for the jobs that walk `order`, from what each of them did. */
export function estimateJobs(
  { jobs, ...history }: History,
  order: RunnerKey[],
  book: PriceBook,
  now: number,
  auto: AutoSettings = { size: DEFAULT_AUTO_SIZE, jobs: [] },
): Omit<JobEstimates, "days"> {
  const estimated = jobs.map((job) => {
    const steps: JobEstimate["steps"] = {};
    const lanes = new Map<string, string>();
    const setting = settingOf(job, auto.jobs);
    const size = setting && (setting.cpus ?? setting.size ?? auto.size);
    for (const key of order) {
      const runner = runnerOn(history.lanes, job, key, size);
      if (!runner) continue;
      lanes.set(key, runner.key);
      steps[key] = estimate(history, job, runner, book, now);
    }
    // An estimate is for one runner, so it says nothing about runs on the provider's others.
    const comparable = job.placed.filter(({ step, lane }) => lanes.get(step) === lane);
    // A job with a first runner of its own goes there whatever the order.
    return { job, steps, comparable: setting?.first ? [] : comparable };
  });
  return {
    order,
    jobs: estimated
      .map(({ job: { repositoryId, repository, workflow, name, placed }, steps }) => ({
        repositoryId,
        repository,
        workflow,
        name,
        runs: placed.reduce((sum, each) => sum + each.runs, 0),
        steps,
      }))
      .filter(({ steps }) => Object.keys(steps).length > 0)
      .sort((a, b) => b.runs - a.runs || a.name.localeCompare(b.name))
      .slice(0, MAX_JOBS),
    alternatives: orderAlternatives(
      order,
      estimated.map(({ steps, comparable }) => ({ steps, placed: comparable })),
    ),
  };
}

/**
 * The estimates for a runner order: the jobs of one repo, the ones that ask for a router config, or
 * else every job that walks the workspace's order.
 */
export async function jobEstimates(
  db: Db,
  workspaceId: string,
  { order, name }: ResolvedRunnerOrder,
  repositoryId?: number,
  now = Date.now(),
): Promise<JobEstimates> {
  const [history, book, autoJobs, [workspace], ownOrders] = await Promise.all([
    cached(JSON.stringify(["job-estimates", workspaceId]), HISTORY_MS, () =>
      readHistory(db, workspaceId, now),
    ),
    loadWorkspacePriceBook(db, { workspaceId }, now),
    listAutoJobs(db, workspaceId, now),
    db
      .select({ autoSize: schema.workspace.autoSize })
      .from(schema.workspace)
      .where(eq(schema.workspace.id, workspaceId))
      .limit(1),
    listRepoRunnerOrders(db, workspaceId),
  ]);
  const own = new Set(ownOrders.map((each) => each.repositoryId));
  const jobs = history.jobs.filter((job) => {
    if (name) return job.router === name;
    if (job.router) return false;
    return repositoryId === undefined
      ? !own.has(job.repositoryId)
      : job.repositoryId === repositoryId;
  });
  return {
    days: ESTIMATE_DAYS,
    ...estimateJobs({ ...history, jobs }, activeKeys(order), book, now, {
      size: workspace?.autoSize ?? DEFAULT_AUTO_SIZE,
      jobs: autoJobs,
    }),
  };
}
