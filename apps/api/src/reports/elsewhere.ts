/**
 * How a hosted runner is doing for everyone else, so a workspace whose jobs a provider didn't start
 * can tell whether it's only them ("It's not just you"). It's a share of other GitHub accounts' jobs
 * on the same provider and platform over the last day.
 *
 * What a workspace sees says nothing about any other one:
 * - Only a rounded percentage leaves this file, never a count of jobs or accounts, or a name.
 * - The viewer's own jobs are left out, so a workspace never sees its own trouble as everyone's.
 * - It takes MIN_ACCOUNTS other accounts with jobs there, MIN_HIT of them affected.
 * - An account counts as at most MAX_JOBS jobs, so a busy one can't decide the number.
 */
import { and, gte, isNotNull, isNull, or, sql } from "drizzle-orm";
import { type Db, schema } from "../db/index.ts";
import { hostedRunner, waitKey } from "../ingest/runner-waits.ts";
import { log } from "../log.ts";
import { cached } from "../report-cache.ts";
import { DAY_MS } from "../time.ts";
import { TAKEOVER_RUNNER_PREFIX } from "../routing/labels.ts";
import { countIf, MISSED_AFTER_MS, NOT_PICKED_UP, RAN, RUNNER_FAILED, WAIT_MS } from "./job-sql.ts";

const MIN_ACCOUNTS = 5;
const MIN_HIT = 3;
const MAX_JOBS = 50;
/** The percentages shown are multiples of this. A share that rounds to none isn't news. */
const STEP = 5;
const MINUTE_MS = 60_000;
const KEEP_MS = 10 * MINUTE_MS;

/** One account's jobs on a provider's runners for one platform. */
export interface AccountJobs extends HostedPlatform {
  installationId: number;
  /** Jobs one of the provider's runners took. */
  ran: number;
  /** Of those, jobs the runner failed before any of their steps ran. */
  failedSetup: number;
  /** Jobs none of the provider's runners took within 10 minutes, whatever ended the wait. */
  missed: number;
  /** Of those, jobs cancelled when GitHub gives up on finding a runner. */
  gaveUp: number;
}

export interface HostedPlatform {
  provider: string;
  platform: string;
}

/** The provider and platform behind a job's labels, or null when no hosted provider runs it. */
export function hostedPlatform(
  labels: string[],
  runnerGroupName: string | null = null,
): HostedPlatform | null {
  const runner = hostedRunner(labels, runnerGroupName);
  if (!runner) return null;
  const { provider, platform } = waitKey(runner);
  return { provider, platform };
}

// GitHub cancels a job after 15 minutes with no runner. One a person or a concurrency group cancelled
// just then counts too, but not the many they cancel earlier or later.
const GAVE_UP = sql`(${NOT_PICKED_UP} and ${schema.jobTiming.conclusion} = 'cancelled'
  and ${schema.jobTiming.completedAt} - ${schema.jobTiming.queuedAt} between ${14 * MINUTE_MS} and ${17 * MINUTE_MS})`;

// A job RelayRunner took off a provider that hadn't started it: its runner isn't the provider's.
const TAKEN_OVER = sql`coalesce(${schema.jobTiming.runnerName}, '') like ${`${TAKEOVER_RUNNER_PREFIX}%`}`;

/**
 * Every account's jobs per hosted provider and platform that finished in the day before `now`.
 *
 * Database cost: a range of job_timing_completed_idx, one day of everyone's jobs. Kept for KEEP_MS,
 * and only read once a workspace has a job it could explain.
 */
function accountJobsQuery(db: Db, now: number) {
  const t = schema.jobTiming;
  return db
    .select({
      installationId: t.installationId,
      labels: t.labels,
      runnerGroupName: t.runnerGroupName,
      ran: sql<number>`${countIf(sql`${RAN} and not ${TAKEN_OVER}`)}`,
      failedSetup: sql<number>`${countIf(sql`${RUNNER_FAILED} and not ${TAKEN_OVER}`)}`,
      missed: sql<number>`${countIf(sql`${NOT_PICKED_UP} or (${TAKEN_OVER} and ${WAIT_MS} >= ${MISSED_AFTER_MS})`)}`,
      gaveUp: sql<number>`${countIf(GAVE_UP)}`,
    })
    .from(t)
    .where(
      and(
        gte(t.completedAt, new Date(now - DAY_MS)),
        isNotNull(t.queuedAt),
        // Routed to a machine: each has a label of its own, and no hosted provider ran it.
        isNull(t.machineId),
        or(RAN, NOT_PICKED_UP),
      ),
    )
    .groupBy(t.installationId, t.labels, t.runnerGroupName);
}

const NONE = { ran: 0, failedSetup: 0, missed: 0, gaveUp: 0 };
const COUNTS = Object.keys(NONE) as (keyof typeof NONE)[];

async function readAccountJobs(db: Db, now: number): Promise<AccountJobs[]> {
  const totals = new Map<string, AccountJobs>();
  for (const { labels, runnerGroupName, installationId, ...counts } of await accountJobsQuery(
    db,
    now,
  )) {
    const on = hostedPlatform(labels, runnerGroupName);
    if (!on) continue;
    const key = `${installationId}:${on.provider}:${on.platform}`;
    const total = totals.get(key) ?? { installationId, ...on, ...NONE };
    for (const count of COUNTS) total[count] += Number(counts[count]);
    totals.set(key, total);
  }
  return [...totals.values()];
}

/** Which jobs count as affected: those GitHub gave up on, or any a provider didn't get going. */
type Trouble = "gave-up" | "not-started";

/** The rounded share of other accounts' jobs in trouble, or null when it can't or needn't be said. */
export function shareElsewhere(
  accounts: AccountJobs[],
  { provider, platform }: HostedPlatform,
  installationId: number,
  trouble: Trouble,
): number | null {
  const others = accounts
    .filter(
      (each) =>
        each.provider === provider &&
        each.platform === platform &&
        each.installationId !== installationId,
    )
    .map(({ ran, failedSetup, missed, gaveUp }) =>
      trouble === "gave-up"
        ? { jobs: ran + gaveUp, hit: gaveUp }
        : { jobs: ran + missed, hit: failedSetup + missed },
    )
    .filter(({ jobs }) => jobs > 0);
  if (others.length < MIN_ACCOUNTS) return null;
  if (others.filter(({ hit }) => hit > 0).length < MIN_HIT) return null;
  let jobs = 0;
  let hit = 0;
  for (const other of others) {
    const weight = Math.min(1, MAX_JOBS / other.jobs);
    jobs += other.jobs * weight;
    hit += other.hit * weight;
  }
  return Math.round(((hit / jobs) * 100) / STEP) * STEP || null;
}

/**
 * Asks about what percentage of other accounts' jobs on the same runners hit `trouble` in the last
 * day: null when too few have jobs there, it hardly happened, or it can't be read. It's only
 * context, so a failed read never fails what it's shown with. Make one per request or sweep: it
 * reads everyone's jobs at most once, on the first question.
 */
export function troubleElsewhere(db: Db) {
  let accounts: Promise<AccountJobs[]> | undefined;
  return async (on: HostedPlatform, installationId: number, trouble: Trouble) => {
    try {
      accounts ??= cached("jobs-elsewhere", KEEP_MS, () => readAccountJobs(db, Date.now()));
      return shareElsewhere(await accounts, on, installationId, trouble);
    } catch (error) {
      log.warn("elsewhere.read_failed", "couldn't read how other workspaces' jobs are doing", {
        error,
      });
      return null;
    }
  };
}
export type AskElsewhere = ReturnType<typeof troubleElsewhere>;
