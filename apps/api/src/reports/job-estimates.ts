// What each routed job should take and cost on every step of a runner order, and what the same order
// with another provider first would have saved, for the Router page. Display only: nothing here
// changes where a job goes.
//
// A job's time on a runner is its own median there once FEW_RUNS runs back it. Without them it's
// the job's median on another runner, scaled by how the two compare on the jobs both ran
// (versusBaseline). Failing both, a runner with as many vCPUs is taken to be as fast, which is a
// guess, so nothing is added up from it. The runner a step gives a job comes from the labels its
// relay asked for in its latest run (readAsked finds the relay), or from where it ran when the pick
// doesn't say. A matrix's legs are jobs of their own, since each can be longer or ask for another
// runner than the rest. Prices are today's list prices, as the job's cost is worked out
// (src/ingest/job-cost.ts).
//
// Savings are orderAlternatives' (@relayrunner/api-types), over the runs that went to the runner a step's estimate is for: a run on
// one the job no longer asks for has another price.
//
// Read saved days from job_report_day. For the rest, readJobsByDay groups quiet days together
// and reads busy days separately so one query doesn't hold up D1. Each job looks up its pick by
// route_decision_pick_idx. Cache each closed day for DAY_MS and the estimates for HISTORY_MS.
import {
  type AutoJobRow,
  type Environment,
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
  BALANCE_KEY,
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
import { and, desc, eq, sql } from "drizzle-orm";
import { type Db, isMissingTable, schema } from "../db/index.ts";
import { isCatalogProvider } from "../providers/catalog/provider-catalog.ts";
import { loadWorkspacePriceBook } from "../providers/prices/prices.ts";
import { cached } from "../report-cache.ts";
import { listAutoJobs, relayJobOf } from "../routing/auto-jobs.ts";
import { isBatchPick } from "../routing/retries.ts";
import { relayNameOf } from "../routing/route-decisions.ts";
import {
  listRepoRunnerOrders,
  type ResolvedRunnerOrder,
  routerNames,
} from "../routing/runner-orders.ts";
import { DAY_MS, HOUR_MS, utcDay } from "../time.ts";
import { readJobsByDay } from "./day-reads.ts";
import { environmentFor } from "./environments.ts";
import {
  ESTIMATE_DAYS,
  type EstimateRow,
  historyQuery,
  MACHINE_LABELS,
  savedEstimates,
} from "./job-estimate-days.ts";
import { d1Source } from "./job-source.ts";
import { inWorkspace, matrixName } from "./job-sql.ts";
import {
  addBucket,
  type Bucket,
  bucketOf,
  type Buckets,
  FEW_RUNS,
  MIN_SHARED_JOBS,
  newestSamples,
  quantile,
  statOf,
  versusBaseline,
} from "./job-times.ts";
import { jobPerMinute } from "./minute-rates.ts";
import { jobBilledMinutes } from "./billed-minutes.ts";
import { freeInPublicRepos, GITHUB_HOSTED_GROUP } from "./runner-rates.ts";
import type { Window } from "./report-window.ts";
import { readSavedDays } from "./saved-days.ts";

const decision = schema.routeDecision;
const repo = schema.githubRepository;
const installation = schema.githubInstallation;

// How long the runs read for them are kept. Half an hour more or less doesn't move a month's medians.
const HISTORY_MS = 30 * 60_000;
// How many of a job's picks to look at to tell which relay is its own. They're of different days or
// runners, so a few go a long way.
const RECENT_PICKS = 10;
// The most jobs to answer, busiest first. A matrix can have hundreds of legs.
const MAX_JOBS = 100;
// A job whose runs are usually further than this from its median, as a share of it, has no usual time.
const MAX_SPREAD = 0.5;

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

type KeyedLane = Lane & { key: string; env?: Environment };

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
  /** The relay that placed it, by its job in the workflow, or null when the pick doesn't say. */
  relay: string | null;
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
  const lane = { key: env.key, labels, group, label: env.label, provider, env };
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

/** What an estimate needs from the history besides the job itself. */
type Estimable = Pick<History, "lanes" | "ratios">;

/** Whether a job's runs are usually nowhere near their median. */
function isUneven({ samples }: Bucket, medianMs: number) {
  if (samples.length < FEW_RUNS) return false;
  const off = samples.map(({ runMs }) => Math.abs(runMs - medianMs)).sort((a, b) => a - b);
  return (quantile(off, 0.5) ?? 0) > medianMs * MAX_SPREAD;
}

/** A job as its rows are added up. */
interface Collected {
  job: JobHistory;
  buckets: Buckets;
  picks: Set<number>;
}

/**
 * The workspace's repos with a pick, and whether each is public. Reads route_decision_pick_idx alone
 * for the picks: a row per repo, however many it has. Most of a busy workspace's jobs can be in repos
 * it doesn't route.
 */
export async function routedRepositories(db: Db, workspaceId: string) {
  const rows = await db
    .select({ id: repo.id, private: repo.private })
    .from(repo)
    .where(
      and(
        inWorkspace(workspaceId, repo.installationId),
        sql`exists (select 1 from ${decision} where ${decision.repositoryId} = ${repo.id})`,
      ),
    )
    .orderBy(repo.id);
  return new Map(rows.map((row) => [row.id, !row.private]));
}

/**
 * Check closed days first. A miss reads the whole batch once, including today. When all closed
 * days are cached, the first miss on a day still changing reads only those days. Each day keeps
 * its own cache key even if a later load groups it with different neighbours.
 */
async function readEstimateDays(
  db: Db,
  workspaceId: string,
  repositoryIds: number[],
  { from, to }: Window,
  now: number,
) {
  const read = async (start: number) => {
    const rows = await db.all<EstimateRow & { utc_day: number }>(
      historyQuery(workspaceId, { from: start, to }, repositoryIds),
    );
    // As for a saved day, only its newest samples can contribute to the monthly estimates.
    for (const row of rows) row.samples = newestSamples(row.samples);
    return Map.groupBy(rows, (row) => Number(row.utc_day) * DAY_MS);
  };
  let batch: ReturnType<typeof read> | undefined;
  const days = (start: number, end: number, ttl: number) => {
    const reads: Promise<EstimateRow[]>[] = [];
    for (let day = start; day < end; day += DAY_MS) {
      const key = JSON.stringify(["job-estimates-day", workspaceId, repositoryIds, day]);
      reads.push(
        cached(key, ttl, async () => {
          const rows = await (batch ??= read(start));
          return rows.get(day) ?? [];
        }),
      );
    }
    return Promise.all(reads);
  };
  // Allow an hour after midnight for the previous day's last jobs to arrive.
  const open = Math.max(from, Math.min(to, utcDay(now - HOUR_MS - 1)));
  const closed = await days(from, open, DAY_MS);
  const current = await days(open, to, HISTORY_MS);
  return [...closed, ...current].flat();
}

async function readHistory(db: Db, workspaceId: string, now: number): Promise<History> {
  const today = utcDay(now);
  const since = today - (ESTIMATE_DAYS - 1) * DAY_MS;
  const repositories = await routedRepositories(db, workspaceId);
  if (repositories.size === 0) return { lanes: {}, ratios: {}, jobs: [] };
  const repositoryIds = [...repositories.keys()];
  const window = { from: since, to: today + DAY_MS };
  const source = d1Source(db, workspaceId);
  const days = await readSavedDays(db, workspaceId, savedEstimates, window, {
    ofDay: (rows) => rows.filter((row) => repositories.has(row.repository_id)),
    read: (stretch) =>
      readJobsByDay(source, stretch, (part) =>
        readEstimateDays(db, workspaceId, repositoryIds, part, now),
      ),
  });

  const lanes: Record<string, Lane> = {};
  // A runner's labels repeat across jobs and days. Resolve each distinct set just once, keeping
  // groups and public runners apart even when they have the same labels.
  const laneKeys = new Map<string, string>();
  const jobs = new Map<string, Collected>();
  for (const row of days.flat()) {
    const isPublic = repositories.get(row.repository_id) ?? false;
    const input = JSON.stringify([row.lane_labels, row.lane_group, isPublic]);
    let lane = laneKeys.get(input);
    if (!lane) {
      const {
        key,
        env: _env,
        ...runner
      } = laneOf(JSON.parse(row.lane_labels) as string[], row.lane_group, isPublic);
      lanes[key] ??= runner;
      laneKeys.set(input, key);
      lane = key;
    }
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
        relay: null,
      },
      buckets: new Map(),
      picks: new Set(),
    };
    jobs.set(id, entry);
    addBucket(entry.buckets, lane, bucketOf(row));
    if (row.step === null || row.pick === null) continue;
    entry.picks.add(Number(row.pick));
    const passed = row.passed?.split(",") ?? [];
    const { placed } = entry.job;
    // Each day has rows of its own.
    const same = placed.find(
      (each) => each.step === row.step && each.lane === lane && `${each.passed}` === `${passed}`,
    );
    if (same) same.runs += Number(row.runs);
    else placed.push({ step: row.step, lane, passed, runs: Number(row.runs) });
  }

  const askedFor = readAsked(db, jobs);
  const timed = new Map<string, Record<string, Stat>[]>();
  for (const { job, picks, buckets } of jobs.values()) {
    const stats: Record<string, Stat> = {};
    for (const [lane, bucket] of buckets) {
      // Jobs the Router didn't place still count toward each pair of runners' relative speed.
      const compare = buckets.size > 1 && bucket.samples.length >= FEW_RUNS;
      if (!picks.size && !compare) continue;
      const stat = statOf(bucket);
      const { samples, medianMs } = stat;
      if (picks.size && medianMs !== null)
        job.times[lane] = { runs: samples, ms: medianMs, varies: isUneven(bucket, medianMs) };
      if (!compare || !medianMs) continue;
      stats[lane] = stat;
      const list = timed.get(lane);
      if (list) list.push(stats);
      else timed.set(lane, [stats]);
    }
  }
  const ratios = compareLanes(timed);
  const placed: JobHistory[] = [];
  for (const [id, pick] of await askedFor)
    if (pick.inputs) placed.push(Object.assign(jobs.get(id)!.job, pick));
  return { lanes, ratios, jobs: placed };
}

/** Visit only the pairs a job actually ran on, instead of scanning every job for every pair. */
function compareLanes(timed: Map<string, Record<string, Stat>[]>) {
  const ratios: History["ratios"] = {};
  for (const [on, jobs] of timed) {
    if (jobs.length < MIN_SHARED_JOBS) continue;
    const shared = new Map<string, Record<string, Stat>[]>();
    for (const job of jobs)
      for (const from of Object.keys(job)) {
        if (from === on) continue;
        const list = shared.get(from);
        if (list) list.push(job);
        else shared.set(from, [job]);
      }
    for (const [from, both] of shared) {
      const versus = versusBaseline(both, on, from);
      if (versus) (ratios[on] ??= {})[from] = versus;
    }
  }
  return ratios;
}

/** What one relay asked for, as its pick kept it. */
export interface RelayPick {
  inputs: RelayInputs;
  unsure: RunnerKey[];
  router: string | null;
  isPersonal: boolean;
  /** The run attempt it picked in, and the runner it got, in lowercase. Null when nothing fit. */
  attempt: number;
  runner: string | null;
  /** The relay's job in the workflow, such as `relay-test (node 24)`. Null when unknown. */
  name: string | null;
  /** The name its setting on the Router page goes by (auto_job). */
  job: string | null;
  /**
   * What tells it from the run's other relays without a name. Only picks from before #1366 have none,
   * so once ESTIMATE_DAYS have passed, relays can be compared by name alone.
   */
  asked: string;
}

/** The relays behind a pick's run, as of its attempt. */
interface PickedRun {
  run: RelayPick[];
  /**
   * The ones that could have placed the pick's jobs. A job is matched to its pick by the runner it
   * got (jobRoutingPick), so when several relays got the same one, it's any of them.
   */
  placed: RelayPick[];
}

/**
 * The relays behind each pick's run, by the pick's id. Each run is read once, however many of its
 * picks are asked for, and each query has one bound value.
 *
 * Database cost: the cross joins make SQLite start from the list and look each entry up. Without them
 * its planner can read all of route_decision instead, however few entries there are.
 */
async function pickedRuns(db: Db, ids: number[]) {
  const runs = new Map<number, PickedRun>();
  if (ids.length === 0) return runs;
  const picks = await db
    .select({
      id: decision.id,
      repositoryId: decision.repositoryId,
      runId: decision.runId,
      attempt: decision.runAttempt,
      runner: decision.runner,
    })
    .from(sql`json_each(${JSON.stringify([...new Set(ids)])}) as pick`)
    .crossJoin(decision)
    .where(sql`${decision.id} = cast(pick.value as bigint)`);
  const keyOf = (pick: { repositoryId: number; runId: number }) =>
    `${pick.repositoryId}:${pick.runId}`;
  const byRun = await readRuns(db, [
    ...new Map(picks.map((pick) => [keyOf(pick), [pick.repositoryId, pick.runId]])).values(),
  ]);
  // The jobs of a run mostly share these.
  const attempts = new Map<string, RelayPick[]>();
  const placed = new Map<string, RelayPick[]>();
  for (const pick of picks) {
    const attempt = `${keyOf(pick)}:${pick.attempt}`;
    const run = attempts.get(attempt) ?? asOf(pick.attempt, byRun.get(keyOf(pick)) ?? []);
    attempts.set(attempt, run);
    const runner = pick.runner?.toLowerCase();
    const key = `${attempt}:${runner}`;
    const got = placed.get(key) ?? run.filter((relay) => relay.runner === runner);
    placed.set(key, got);
    runs.set(pick.id, { run, placed: got });
  }
  return runs;
}

/**
 * The relays whose answer stood in a run attempt, given all the run's picks, newest attempt first.
 * "Re-run failed jobs" sends a job back to the runner of an earlier attempt's pick, unless its relay
 * picked again since. Without names there's no telling whether it did, so both are kept.
 */
function asOf(attempt: number, picks: RelayPick[]) {
  const newest = new Map<string, number>();
  return picks.filter((pick) => {
    if (pick.attempt > attempt) return false;
    if (pick.name === null) return true;
    const last = newest.get(pick.name) ?? pick.attempt;
    newest.set(pick.name, last);
    return last === pick.attempt;
  });
}

/** Every pick of the runs, given as [repository id, run id], by `<repository id>:<run id>`. */
async function readRuns(db: Db, keys: number[][]) {
  const rows = await db
    .select({
      id: decision.id,
      repositoryId: decision.repositoryId,
      runId: decision.runId,
      attempt: decision.runAttempt,
      runner: decision.runner,
      step: decision.step,
      router: decision.router,
      ownOrder: decision.ownOrder,
      skipped: decision.skipped,
      machine: decision.machine,
      github: decision.github,
      hosted: decision.hosted,
      pickJobId: decision.pickJobId,
      accountType: installation.accountType,
    })
    .from(sql`json_each(${JSON.stringify(keys)}) as run`)
    .crossJoin(decision)
    .leftJoin(repo, eq(repo.id, decision.repositoryId))
    .leftJoin(installation, eq(installation.id, repo.installationId))
    .where(
      sql`${decision.repositoryId} = cast(run.value ->> 0 as bigint)
        and ${decision.runId} = cast(run.value ->> 1 as bigint)`,
    )
    .orderBy(desc(decision.runAttempt), decision.id);
  const names = await relayNames(
    db,
    rows.map(({ id }) => id),
  );
  const runs = new Map<string, RelayPick[]>();
  for (const row of rows) {
    const inputs = relayInputs({ machine: row.machine, github: row.github, ...row.hosted });
    // A relay that routes several jobs never sends them to a machine.
    const batch = isBatchPick(row);
    if (batch) inputs.machine = [];
    const unsure: RunnerKey[] = [];
    // Picks don't keep these providers' inputs, but the walk says whether it could use one.
    for (const key of SANDBOX_PROVIDER_IDS) {
      const skip = row.skipped.find((each) => each.key === key);
      if (row.step !== key && (!skip || BEFORE_INPUTS.includes(skip.reason))) unsure.push(key);
      else if (skip?.reason !== "not_configured") inputs[key] = [AUTO];
    }
    const entry = relayNameOf(null, row.pickJobId);
    const name = names.get(row.id) ?? entry;
    // One of several jobs has its setting under its own name, whatever calls the workflow.
    const settingName = batch ? entry : name;
    // A linked repo's router config wasn't asked for, and the repo can have left it since.
    const router = row.ownOrder ? null : row.router;
    const pick: RelayPick = {
      inputs,
      unsure,
      router,
      isPersonal: row.accountType === "User",
      attempt: row.attempt,
      runner: row.runner?.toLowerCase() ?? null,
      name,
      job: settingName && relayJobOf(settingName),
      // Some providers' labels carry the run's id.
      asked: JSON.stringify([router, inputs.machine, row.github, row.hosted]).replaceAll(
        String(row.runId),
        "",
      ),
    };
    const key = `${row.repositoryId}:${row.runId}`;
    const run = runs.get(key);
    if (run) run.push(pick);
    else runs.set(key, [pick]);
  }
  return runs;
}

/** Which relay each decision was for, by its id. Picks from before they were kept have none. */
async function relayNames(db: Db, ids: number[]) {
  const relay = schema.routeDecisionRelay;
  try {
    const rows = await db
      .select({ decisionId: relay.decisionId, job: relay.job })
      .from(sql`json_each(${JSON.stringify(ids)}) as pick`)
      .crossJoin(relay)
      .where(sql`${relay.decisionId} = cast(pick.value as bigint)`);
    return new Map(rows.map(({ decisionId, job }) => [decisionId, job]));
  } catch (error) {
    // Until the table's migration has run.
    if (!isMissingTable(error)) throw error;
    return new Map<number, string>();
  }
}

// A job's `name:` is often its id in other words: `Unit tests` for `unit-tests`.
const slug = (name: string) => name.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "-");

/** A job's name in two: `test (node 24)` is `test` and ` (node 24)`. */
export function splitLeg(name: string): [id: string, leg: string] {
  let open = 0;
  // From the end, since a caller can have a leg too: `ci (linux) / test (node 24)`.
  for (let at = name.endsWith(")") ? name.length - 1 : 0; at > 0; at -= 1) {
    if (name[at] === ")") open += 1;
    else if (name[at] === "(" && (open -= 1) === 0)
      return name[at - 1] === " " ? [name.slice(0, at - 1), name.slice(at - 1)] : [name, ""];
  }
  return [name, ""];
}

/**
 * The relays that placed a job and are named as `relayrunner init` would for it, a matrix's own leg
 * over the others: `relay-test` for `test`, and `ci / relay-test` for `ci / test`. When the run has a
 * `relay-test`, `init` may have had to call the job's own `relay-test-2`, so that could be it too.
 */
export function relaysNamedFor(job: string, { run, placed }: PickedRun) {
  const [id, leg] = splitLeg(job);
  const at = id.lastIndexOf(" / ");
  const start = at < 0 ? 0 : at + 3;
  const relay = slug(`${id.slice(0, start)}relay-${id.slice(start)}`);
  const nameOf = ({ name }: RelayPick) => (name === null ? "" : slug(splitLeg(name)[0]));
  const taken = run.some((pick) => nameOf(pick) === relay);
  const named = placed.filter((pick) => {
    const name = nameOf(pick);
    return (
      name === relay || (taken && name.startsWith(relay) && /^-\d+$/.test(name.slice(relay.length)))
    );
  });
  const own = named.filter(({ name }) => leg !== "" && splitLeg(name!)[1] === leg);
  return own.length > 0 ? own : named;
}

/** Whether two picks were for the same relay. One's name stays when what it asks for changes. */
const sameRelay = (a: RelayPick, b: RelayPick) =>
  a.name !== null && b.name !== null ? a.name === b.name : a.asked === b.asked;

/**
 * Which of `relays`, of a job's latest run, could be its own, given the relays that could have placed
 * it in earlier runs: its own is one of them every time. A run with a relay that `latestRun` doesn't
 * have says nothing, since the workflow has changed since and that one may have been the job's.
 */
export function narrow(relays: RelayPick[], latestRun: RelayPick[], earlier: RelayPick[][]) {
  let left = relays;
  for (const picks of earlier) {
    if (!picks.every((pick) => latestRun.some((relay) => sameRelay(relay, pick)))) continue;
    const both = left.filter((relay) => picks.some((pick) => sameRelay(relay, pick)));
    if (both.length > 0) left = both;
  }
  return left;
}

/** What each job asked for, by its key in `jobs`, from the relays that could have placed it. */
async function readAsked(db: Db, jobs: Map<string, Collected>) {
  const recent = [...jobs].flatMap(([id, { job, picks }]) => {
    const ids = [...picks].sort((a, b) => b - a).slice(0, RECENT_PICKS);
    return ids.length > 0 ? [{ id, name: job.name, ids }] : [];
  });
  const latest = await pickedRuns(
    db,
    recent.map(({ ids }) => ids[0]!),
  );
  const routed = recent.flatMap(({ id, name, ids: [last, ...ids] }) => {
    const picked = latest.get(last!);
    if (!picked) return [];
    const named = relaysNamedFor(name, picked);
    const relays = named.length > 0 ? named : picked.placed;
    const settled = relays.every((relay) => sameRelay(relay, relays[0]!));
    return [{ id, relays, run: picked.run, earlier: settled ? [] : ids }];
  });
  // Most jobs are settled by their latest run, so only the others' earlier ones are read.
  const before = await pickedRuns(
    db,
    routed.flatMap(({ earlier }) => earlier),
  );
  return new Map(
    routed.map(({ id, relays, run, earlier }) => [
      id,
      agreed(
        narrow(
          relays,
          run,
          earlier.map((pick) => before.get(pick)?.placed ?? []),
        ),
      ),
    ]),
  );
}

/**
 * What `relays` all asked for. What they don't agree on is left `unsure`, and a job they'd send down
 * different orders has no inputs, so it's left out.
 */
function agreed(
  relays: RelayPick[],
): Pick<JobHistory, "inputs" | "unsure" | "router" | "isPersonal" | "relay"> {
  const { inputs, router, isPersonal } = relays[0]!;
  // The legs of a matrix are one job in the workflow, with one setting.
  const [relay = null, ...others] = new Set(relays.map(({ job }) => job));
  return {
    inputs: relays.every((relay) => relay.router === router) ? inputs : null,
    unsure: RUNNER_KEYS.filter((key) =>
      relays.some(
        (relay) => relay.unsure.includes(key) || `${relay.inputs[key]}` !== `${inputs[key]}`,
      ),
    ),
    router,
    isPersonal,
    relay: others.length > 0 ? null : relay,
  };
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
  // Balance chooses its provider at the pick, so there's no one runner to estimate from.
  if (key === BALANCE_KEY) return null;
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
    if (times[hosted.key]) return hosted;
    // A larger runner can be in a group of the organization's own.
    const grouped = laneOf(labels, null, isPublic);
    return times[grouped.key] ? grouped : hosted;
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
  runner: KeyedLane,
  book: PriceBook,
  now: number,
): StepEstimate {
  const { key: lane, labels, group, provider } = runner;
  // A leased runner's price is set when it's leased, so there's no list price to go by.
  const rate = runner.leased
    ? null
    : jobPerMinute(
        book,
        provider,
        runner.env ?? environmentFor(labels, group, null),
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
      usd: rate ? jobBilledMinutes(labels, group, ms) * rate : rate,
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
 * setting, and by the job's name when its pick doesn't say which relay it was: one with a `name:` in
 * its workflow isn't recognized then.
 */
function settingsOf(autoJobs: AutoJobRow[]) {
  const key = (repositoryId: number, workflow: string | null, relay: string | null) =>
    JSON.stringify([repositoryId, workflow, relay]);
  const settings = new Map<string, AutoJobRow>();
  for (const auto of autoJobs) {
    if (auto.pinned !== null) continue;
    const id = key(auto.repositoryId, auto.workflow, auto.relayJob);
    // Two workflow files can share a name. Keep the first, as listAutoJobs orders them.
    if (!settings.has(id)) settings.set(id, auto);
  }
  return (job: JobHistory) => {
    const relay = job.relay ?? relayJobFor(matrixName(job.name) ?? job.name);
    return settings.get(key(job.repositoryId, job.workflow, relay)) ?? null;
  };
}

/** Estimates for the jobs that walk `order`, from what each of them did. */
export function estimateJobs(
  { jobs, ...history }: History,
  order: RunnerKey[],
  book: PriceBook,
  now: number,
  auto: AutoSettings = { size: DEFAULT_AUTO_SIZE, jobs: [] },
): Omit<JobEstimates, "days"> {
  const settingOf = settingsOf(auto.jobs);
  const estimated = jobs.map((job) => {
    const steps: JobEstimate["steps"] = {};
    const lanes = new Map<string, string>();
    const setting = settingOf(job);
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
  const [history, book, autoJobs, [workspace], ownOrders, names] = await Promise.all([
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
    name ? routerNames(db, workspaceId, name) : null,
  ]);
  // A repo's own order has no name, which no router config has either.
  const own = new Map(ownOrders.map((each) => [each.repositoryId, each.router ?? ""]));
  const jobs = history.jobs.filter((job) => {
    // A linked repo's jobs walk its router config's order without asking for it.
    const walks = job.router ?? own.get(job.repositoryId) ?? null;
    if (repositoryId !== undefined) return job.repositoryId === repositoryId && !job.router;
    return names ? walks !== null && names.includes(walks) : walks === null;
  });
  return {
    days: ESTIMATE_DAYS,
    ...estimateJobs({ ...history, jobs }, activeKeys(order), book, now, {
      size: workspace?.autoSize ?? DEFAULT_AUTO_SIZE,
      jobs: autoJobs,
    }),
  };
}
