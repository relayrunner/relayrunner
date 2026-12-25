// Skipping a hosted provider's runner type while it isn't starting jobs, kept free of Durable
// Object APIs so it can be tested on its own.
//
// A runner type (a provider and one of its labels, such as depot's `depot-ubuntu-24.04`) trips
// when its last few jobs in a workspace didn't get going: no runner picked them up, or the job
// failed in "Set up job" before any of its own steps (the provider refusing it, say, once its
// free minutes ran out). The Router then skips that step until a timer runs out, lets one job
// through as a trial, and clears it once a job gets past setup there. A job that ran its steps
// and failed says nothing about the runner's health.
//
// The 15-minute sweep (sweepProviderHealth) reads each workspace's recent jobs on hosted provider
// labels and hands them to the workspace's Router, which keeps the state (updateHealth).

import { MISSED_AFTER_MS, RUNNER_FAILED } from "../reports/job-sql.ts";
import { isOtherTakeoverRunner, isTakeoverRunner, TAKEOVER_RUNNER_PREFIX } from "./labels.ts";
import { hostedProviderOf, type HostedProviderId } from "@relayrunner/providers";
import { and, eq, gte, isNull, max, or, sql } from "drizzle-orm";
import { createDb, createReplicaDb, schema } from "../db/index.ts";
import type { Env } from "../env.ts";
import type { Unhealthy } from "./routing.ts";
import { log } from "../log.ts";
import { DAY_MS } from "../time.ts";
import { openStalls, recordStalls } from "../alerts/provider-stalls.ts";

const table = schema.jobTiming;

// This many jobs in a row that didn't get going trip a runner type.
export const TRIP_AFTER = 3;
// Only jobs whose outcome is this recent count toward a trip.
export const WINDOW_MS = 30 * 60_000;
// The first wait before a trial job, doubled after each failed trial up to MAX_BACKOFF_MS.
export const FIRST_BACKOFF_MS = 10 * 60_000;
export const MAX_BACKOFF_MS = 60 * 60_000;
// A trial job with no outcome after this long (cancelled before GitHub queued it, say) lets
// another one through.
export const TRIAL_TIMEOUT_MS = 30 * 60_000;

/** A runner type's state in one workspace. Healthy entries are kept only to remember `clearedAt`. */
export interface LabelHealth {
  key: HostedProviderId;
  label: string;
  // When it tripped, or null once it's healthy again.
  trippedAt: number | null;
  // How many jobs in a row didn't get going when it tripped.
  misses: number;
  // When the next trial job may go.
  retryAt: number;
  backoffMs: number;
  // When the trial job went, or null while none is out.
  trialAt: number | null;
  // When its newest missed job counted as missed. Not on states from before 2026-12-25.
  missedAt?: number;
  // When it last recovered or someone cleared it: older jobs never trip it again.
  clearedAt: number | null;
}

/** One recent job on a hosted provider label, as the sweep read it. */
export interface JobSignal {
  key: HostedProviderId;
  label: string;
  queuedAt: number;
  // When a runner started it and it got past setup, or null.
  startedAt: number | null;
  // When it failed in setup, before any of its own steps, or null.
  failedAt: number | null;
  // It failed in setup, or finished or was still waiting MISSED_AFTER_MS after it queued with no
  // runner.
  missed: boolean;
}

export const healthId = (key: string, label: string) => `${key}:${label.toLowerCase()}`;

/** A runner type back in use: it recovered, or someone pressed "Try again now". */
export const cleared = (state: LabelHealth, now: number): LabelHealth => ({
  ...state,
  trippedAt: null,
  trialAt: null,
  clearedAt: now,
});

// Appends `value` to the list at `key`.
function append<K, V>(map: Map<K, V[]>, key: K, value: V) {
  const list = map.get(key);
  if (list) list.push(value);
  else map.set(key, [value]);
}

// When a job's outcome was known: it got going, it failed in setup, or it had waited long enough
// to count.
const outcomeAt = (job: JobSignal) =>
  job.startedAt ?? job.failedAt ?? job.queuedAt + MISSED_AFTER_MS;

// When the newest missed job counted as missed, from outcomes in order.
function lastMiss(outcomes: JobSignal[]) {
  const job = outcomes.findLast((outcome) => outcome.missed);
  return job && outcomeAt(job);
}

/**
 * The next state of every runner type with recent jobs or a state: trips one whose last TRIP_AFTER
 * outcomes were all misses, clears one a job got going on after it tripped, and backs off
 * again when the trial job missed. Returns only the entries that changed (null: delete it).
 */
export function updateHealth(
  states: Map<string, LabelHealth>,
  jobs: JobSignal[],
  now: number,
): Map<string, LabelHealth | null> {
  const byLabel = new Map<string, JobSignal[]>();
  for (const job of jobs) append(byLabel, healthId(job.key, job.label), job);
  const changes = new Map<string, LabelHealth | null>();
  for (const id of new Set([...states.keys(), ...byLabel.keys()])) {
    const state = states.get(id);
    const outcomes = (byLabel.get(id) ?? [])
      .filter((job) => job.startedAt !== null || job.missed)
      .sort((a, b) => outcomeAt(a) - outcomeAt(b));
    if (state?.trippedAt != null) {
      const { trippedAt, trialAt } = state;
      const missedAt = lastMiss(outcomes) ?? state.missedAt;
      if (outcomes.some((job) => job.startedAt !== null && job.startedAt >= trippedAt))
        changes.set(id, cleared(state, now));
      else if (trialAt !== null && outcomes.some((job) => job.missed && job.queuedAt >= trialAt)) {
        const backoffMs = Math.min(state.backoffMs * 2, MAX_BACKOFF_MS);
        changes.set(id, { ...state, backoffMs, retryAt: now + backoffMs, trialAt: null, missedAt });
      } else if (missedAt !== state.missedAt) changes.set(id, { ...state, missedAt });
      continue;
    }
    const since = Math.max(now - WINDOW_MS, state?.clearedAt ?? 0);
    const recent = outcomes.filter((job) => outcomeAt(job) > since);
    const last = recent.slice(-TRIP_AFTER);
    if (last.length === TRIP_AFTER && last.every((job) => job.missed)) {
      const [first] = last;
      changes.set(id, {
        key: first.key,
        label: first.label,
        trippedAt: now,
        misses: recent.length - recent.findLastIndex((job) => !job.missed) - 1,
        retryAt: now + FIRST_BACKOFF_MS,
        backoffMs: FIRST_BACKOFF_MS,
        trialAt: null,
        missedAt: outcomeAt(last.at(-1)!),
        clearedAt: state?.clearedAt ?? null,
      });
    } else if (state && (state.clearedAt ?? 0) < now - WINDOW_MS) changes.set(id, null);
  }
  return changes;
}

/** A runner type that isn't starting a workspace's jobs. */
export type StalledRunner = Pick<LabelHealth, "key" | "label" | "misses">;

/**
 * The tripped runner types worth telling someone about. One nobody has sent a job for a day, such as
 * a provider that left the runner order, stays tripped but is no longer anyone's problem.
 */
export function stalledRunners(states: Map<string, LabelHealth>, now: number): StalledRunner[] {
  // Without a time of its last miss, its last trial's is close.
  return [...states.values()]
    .filter(
      ({ trippedAt, retryAt, missedAt = retryAt }) =>
        trippedAt !== null && missedAt >= now - DAY_MS,
    )
    .map(({ key, label, misses }) => ({ key, label, misses }));
}

/** What a pick does with a runner type: take it, take it as the trial job, or skip it. */
export type HealthGate = "ok" | "trial" | Unhealthy;

/** Whether a tripped runner may take its trial job: its timer ran out, and no trial is out. */
export const trialDue = (
  state: { retryAt: number; trialAt: number | null },
  now: number,
): boolean =>
  now >= state.retryAt && (state.trialAt === null || now - state.trialAt >= TRIAL_TIMEOUT_MS);

/** What a pick does with a runner type. A `peek` never answers a trial, as with missGate. */
export function healthGate(state: LabelHealth | undefined, now: number, peek = false): HealthGate {
  if (state?.trippedAt == null) return "ok";
  if (!peek && trialDue(state, now)) return "trial";
  return { misses: state.misses, retryAt: state.retryAt };
}

type SweepRow = {
  id: number;
  workspaceId: string;
  labels: string[];
  queuedAt: Date | null;
  startedAt: Date | null;
  completedAt: Date | null;
  runnerName: string | null;
  conclusion: string | null;
  // It failed before any of its own steps ran (RUNNER_FAILED).
  runnerFailed: boolean | number | null;
};

/**
 * The sweep's rows as signals: single-label jobs on a hosted provider's label. A job RelayRunner
 * took over (src/routing/provider-takeover.ts) ran on our runner, not the provider's, so it counts
 * by how long it waited. One a takeover's runner took in place of another job says nothing.
 */
export function jobSignals(rows: SweepRow[], now: number): Map<string, JobSignal[]> {
  const byWorkspace = new Map<string, JobSignal[]>();
  for (const row of rows) {
    if (row.labels.length !== 1 || !row.queuedAt || row.conclusion === "skipped") continue;
    const [label] = row.labels;
    const key = hostedProviderOf(label);
    if (!key) continue;
    const takeover = row.runnerName !== null && isTakeoverRunner(row.runnerName);
    if (takeover && isOtherTakeoverRunner(row.runnerName!, row.id)) continue;
    const queuedAt = row.queuedAt.getTime();
    const ran = row.startedAt !== null && row.runnerName !== null && !takeover;
    const failedSetup = ran && !!row.runnerFailed;
    const signal: JobSignal = {
      key,
      label,
      queuedAt,
      startedAt: ran && !failedSetup ? row.startedAt!.getTime() : null,
      failedAt: failedSetup ? (row.completedAt ?? row.startedAt!).getTime() : null,
      missed:
        failedSetup || (!ran && (row.completedAt?.getTime() ?? now) - queuedAt >= MISSED_AFTER_MS),
    };
    append(byWorkspace, row.workspaceId, signal);
  }
  return byWorkspace;
}

// A job its own runner started that got past setup, as jobSignals reads it.
const GOT_GOING = sql`(${table.startedAt} is not null and ${table.runnerName} is not null
  and ${table.runnerName} not like ${`${TAKEOVER_RUNNER_PREFIX}%`} and not coalesce(${RUNNER_FAILED}, false))`;

/**
 * Every workspace's jobs with one label queued since `since`, for jobSignals. Of a label's jobs that
 * got going only the newest start matters, so those are one row with the latest of each time. Most
 * jobs get going, and D1 answers nothing else while it sends every one. Read from a replica, so
 * routing doesn't wait for it.
 */
const recentJobs = (env: Env, since: Date): Promise<SweepRow[]> =>
  createReplicaDb(env.DB)
    .select({
      id: sql<number>`max(${table.id})`,
      workspaceId: schema.workspace.id,
      labels: table.labels,
      queuedAt: max(table.queuedAt),
      startedAt: max(table.startedAt),
      completedAt: max(table.completedAt),
      runnerName: max(table.runnerName),
      conclusion: max(table.conclusion),
      runnerFailed: sql<number | null>`max(${RUNNER_FAILED})`,
    })
    .from(table)
    .innerJoin(schema.workspace, eq(schema.workspace.installationId, table.installationId))
    .where(
      and(
        // Implied by queuedAt, but lets D1 use the completed_at index and the unfinished-jobs one.
        or(gte(table.completedAt, since), isNull(table.completedAt)),
        gte(table.queuedAt, since),
        sql`json_array_length(${table.labels}) = 1`,
        sql`coalesce(${table.conclusion}, '') <> 'skipped'`,
      ),
    )
    .groupBy(
      schema.workspace.id,
      table.labels,
      sql`case when ${GOT_GOING} then null else ${table.id} end`,
    );

/**
 * Every 15 minutes: each workspace's jobs on hosted provider labels from the last WINDOW_MS (plus
 * the wait it takes to count as missed), handed to its Router. The runner types it finds stalled are
 * told to the workspace (src/alerts/provider-stalls.ts).
 */
export async function sweepProviderHealth(env: Env, now = Date.now()) {
  const db = createDb(env.DB);
  const rows = await recentJobs(env, new Date(now - WINDOW_MS - MISSED_AFTER_MS));
  const byWorkspace = jobSignals(rows, now);
  // A workspace that stopped sending jobs is asked too, so its stall can clear.
  const open = await openStalls(db);
  const stalled: { workspaceId: string; runner: StalledRunner }[] = [];
  const unread = new Set<string>();
  await Promise.all(
    [...new Set([...byWorkspace.keys(), ...open.keys()])].map(async (workspaceId) => {
      try {
        const jobs = byWorkspace.get(workspaceId) ?? [];
        const runners = await env.ROUTER.getByName(workspaceId).updateHealth(jobs, now);
        stalled.push(...runners.map((runner) => ({ workspaceId, runner })));
      } catch (error) {
        for (const key of open.get(workspaceId) ?? []) unread.add(key);
        log.warn("provider.health_update_failed", "provider health update failed", {
          workspaceId,
          error,
        });
      }
    }),
  );
  await recordStalls(db, stalled, unread, new Date(now));
}
