/**
 * Routed jobs that have waited a long time for a runner, so a workspace's owners and admins hear why
 * and what to do before they have to ask. The 15-minute cron finds the jobs still queued and keeps
 * one health issue per workspace (src/operator/health-issues.ts) while MIN_JOBS or more have waited
 * WAITED_MS, or one has waited ONE_JOB_MS. The health alert sweep then sends the email
 * (src/alerts/workspace-alerts.ts).
 *
 * Unlike the offline alerts (src/alerts/runner-issues.ts), laptops and personal runners count here: a
 * job only waits in line for a machine that's online, and its owner may not know it's behind.
 */
import type { WaitedMachine } from "@relayrunner/email";
import { isNewerVersion } from "@relayrunner/machine-protocol";
import { sandboxOfLabels } from "@relayrunner/providers/sandbox";
import { RUNNER_LABELS, type RunnerKey } from "@relayrunner/runner-order";
import { sql } from "drizzle-orm";
import { type Db, schema } from "../db/index.ts";
import type { LineEntry } from "../durable-objects/router.ts";
import type { Env } from "../env.ts";
import { workflowJobState } from "../github/actions-api.ts";
import { appInstallationToken } from "../github/github-app.ts";
import { routingLabelFromLabels } from "../github/github-runners.ts";
import { recordJobStateFromGitHub } from "../ingest/jobs.ts";
import { log } from "../log.ts";
import {
  type HealthAlert,
  type Outcome,
  recordSweep,
  type WorkspaceAlert,
} from "../operator/health-issues.ts";
import { jobRoutingPick } from "../reports/job-sql.ts";
import { type FailedPick, unroutableCause } from "../reports/unroutable-cause.ts";
import { DAY_MS, HOUR_MS } from "../time.ts";
import { mostCommon } from "./most-common.ts";

const WAITED_MS = 30 * 60_000;
const MIN_JOBS = 3;
const ONE_JOB_MS = 2 * HOUR_MS;
/** A full machine that ran no job for this long may be counting jobs that never started. */
const IDLE_MS = 30 * 60_000;
/** The first CLI that stops a runner whose job went elsewhere, so it can't stay full by itself. */
const CLEARS_STUCK_JOBS = "0.40.0";
/** How many jobs GitHub is asked about per workspace, longest wait first, and how many at once. */
const MAX_ASKED = 50;
const ASKED_AT_ONCE = 5;
/** Reasons an email lists, in runner order. */
const MAX_REASONS = 4;

const PREFIX = "long-waits:";

/** A routed job no runner has taken. */
type WaitingJob = {
  id: number;
  workspaceId: string;
  installationId: number;
  repo: string;
  label: string;
  /** The runner order step that took it. */
  step: RunnerKey;
  /** The connected machine it was sent to, when it hasn't started there. */
  machineId: string | null;
  since: number;
};

/**
 * Every job queued for WAITED_MS or longer in a run with a pick, the longest first, with the step its
 * pick chose: null for a job no pick routed (waitingJobs leaves those out, so SQLite looks the pick up
 * once). A job's wait starts when its
 * workflow_job row was last written, by its `queued` webhook, so time spent on an approval or a
 * concurrency group doesn't count. GitHub ends a job that has queued for a day. Its job_timing row can
 * be older, from before an approval, and is kept for a week.
 *
 * Database cost: named, because without fresh statistics SQLite may scan all of job_timing instead,
 * job_timing_unfinished_idx holds only jobs that haven't finished. The rest are lookups by key per
 * job in it.
 */
export function waitingJobsQuery(now: number) {
  const { jobTiming: t, workflowJob: j, workspace: w, routeDecision: d } = schema;
  return sql`
    select ${j.id} as id, ${w.id} as "workspaceId", ${j.installationId} as "installationId",
      ${j.repositoryFullName} as repo, ${j.labels} ->> 0 as label, ${j.machineId} as "machineId",
      ${j.updatedAt} as since,
      (select ${d.step} from ${d} where ${d.id} = ${jobRoutingPick}) as step
    from ${t} indexed by job_timing_unfinished_idx cross join ${j} cross join ${w}
    where ${t.completedAt} is null
      and ${t.createdAt} >= ${now - 7 * DAY_MS} and ${t.createdAt} <= ${now - WAITED_MS}
      and ${j.id} = ${t.id} and ${j.kind} = 'job' and ${j.status} = 'queued'
      and ${j.runnerName} is null
      and ${j.updatedAt} >= ${now - DAY_MS} and ${j.updatedAt} <= ${now - WAITED_MS}
      and json_array_length(${j.labels}) = 1
      and ${w.installationId} = ${j.installationId}
    order by ${j.updatedAt}`;
}

export async function waitingJobs(db: Db, now: number) {
  const rows = await db.all<WaitingJob>(waitingJobsQuery(now));
  return Map.groupBy(
    rows.filter((row) => row.step),
    (row) => row.workspaceId,
  );
}

const isLong = (jobs: WaitingJob[], now: number) =>
  jobs.length >= MIN_JOBS || jobs.some((job) => now - job.since >= ONE_JOB_MS);

/**
 * The 15-minute check: opens or keeps an issue per workspace whose jobs wait too long, clears the
 * rest. A lost webhook leaves a job queued here that has long started, so GitHub is asked first. When
 * it can't be, the workspace's issue stays as it was.
 */
export async function sweepLongWaits(env: Env, db: Db, now = new Date()) {
  const at = now.getTime();
  const waiting = [...(await waitingJobs(db, at))].filter(([, jobs]) => isLong(jobs, at));
  const unread = new Set<string>();
  const outcomes = await Promise.all(
    waiting.map(async ([workspaceId, jobs]): Promise<Outcome[]> => {
      const key = PREFIX + workspaceId;
      try {
        const queued = await stillQueued(env, db, jobs, (some) => isLong(some, at));
        // Kept for the open alerts, which don't ask GitHub again (openLongWait).
        return isLong(queued, at) ? [{ key, kind: "long-waits", error: mainStep(queued) }] : [];
      } catch (error) {
        notConfirmed(workspaceId, error);
        unread.add(key);
        return [];
      }
    }),
  );
  await recordSweep(db, ["long-waits"], outcomes.flat(), unread, now);
}

const notConfirmed = (workspaceId: string, error: unknown) =>
  log.warn("sweep.long_waits_not_confirmed", "long waits not checked with GitHub", {
    workspaceId,
    error,
  });

/**
 * The jobs GitHub still has queued, from the longest wait on, until they're `enough` when that's set.
 * One that has started is saved as such, so it isn't asked about again. Past MAX_ASKED, jobs are
 * taken as queued. They're one workspace's, so one installation's.
 */
async function stillQueued(
  env: Env,
  db: Db,
  jobs: WaitingJob[],
  enough?: (queued: WaitingJob[]) => boolean,
) {
  const token = await appInstallationToken(env, jobs[0]!.installationId);
  const queued: WaitingJob[] = [];
  for (let i = 0; i < Math.min(jobs.length, MAX_ASKED); i += ASKED_AT_ONCE) {
    const asked = await Promise.all(
      jobs.slice(i, i + ASKED_AT_ONCE).map(async (job) => {
        const state = await workflowJobState(token, job.repo, job.id);
        if (state) await recordJobStateFromGitHub(db, job.id, state);
        return state?.status === "queued" ? [job] : [];
      }),
    );
    queued.push(...asked.flat());
    if (enough?.(queued)) return queued;
  }
  return [...queued, ...jobs.slice(MAX_ASKED)];
}

/** The long waits due to be told (from sendHealthAlerts), with their likely reason. */
export async function longWaitAlerts(
  env: Env,
  db: Db,
  alerts: HealthAlert[],
  now = new Date(),
): Promise<WorkspaceAlert[]> {
  const due = alerts.filter((alert) => alert.kind === "long-waits" && alert.state === "failing");
  if (!due.length) return [];
  const waiting = await waitingJobs(db, now.getTime());
  const found = await Promise.all(
    due.map(async ({ key, reminder, since }) => {
      const workspaceId = key.slice(PREFIX.length);
      const rows = waiting.get(workspaceId) ?? [];
      // Too few are left since the check.
      if (!isLong(rows, now.getTime())) return [];
      // The check stops at enough jobs to send this. The count and the longest wait need them all.
      const jobs = await stillQueued(env, db, rows).catch((error: unknown) => {
        notConfirmed(workspaceId, error);
        return rows;
      });
      if (!isLong(jobs, now.getTime())) return [];
      return [{ workspaceId, reminder, since, problem: await waitingProblem(env, db, jobs, now) }];
    }),
  );
  return found.flat();
}

/** The runner order step most of the jobs wait for. */
const mainStep = (jobs: WaitingJob[]) => mostCommon(jobs.map((job) => job.step))[0]!;

/** What jobs waiting for a runner order step wait for. */
export const waitedRunners = (step: string) =>
  step === "machine"
    ? "self-hosted runners"
    : `${RUNNER_LABELS[step as RunnerKey] ?? "their"} runners`;

/** An open long wait in words, from its issue alone: the step most of the jobs wait for. */
export function openLongWait(step: string) {
  const runners = waitedRunners(step);
  return {
    title: `Jobs have waited a long time for ${runners}`,
    body: `At the last check, 3 or more jobs had each waited over 30 minutes for a runner, or one over 2 hours, most of them for ${runners}. The runners may be busy, stuck or at a limit on the account. See which jobs are queued, and add or fix a later step in the runner order so new jobs can go there.`,
  };
}

/** What the email says: about the runners most of the jobs wait for, counting the others. */
async function waitingProblem(env: Env, db: Db, jobs: WaitingJob[], now: Date) {
  const step = mainStep(jobs);
  const main = jobs.filter((job) => job.step === step);
  return {
    kind: "jobs-waiting" as const,
    count: main.length,
    waitedMs: now.getTime() - main[0]!.since,
    repos: mostCommon(main.map((job) => job.repo)).slice(0, 2),
    others: jobs.length - main.length,
    waitingFor:
      step === "machine"
        ? await machineWait(env, db, main, now)
        : {
            kind: "provider" as const,
            // An old decision can name a provider that has since gone.
            name: RUNNER_LABELS[step] ?? null,
            startedByUs: sandboxOfLabels([main[0]!.label]) !== null,
          },
  };
}

/** The machines the jobs wait for, and why nothing else in the runner order took them. */
async function machineWait(env: Env, db: Db, jobs: WaitingJob[], now: Date) {
  const line = await env.ROUTER.getByName(jobs[0]!.workspaceId)
    .line()
    // The email still says how many wait, and for how long.
    .catch((error: unknown) => {
      log.warn("sweep.long_waits_line_not_read", "waiting line not read", {
        workspaceId: jobs[0]!.workspaceId,
        error,
      });
      return { machineIds: [] as string[], jobs: [] as LineEntry[] };
    });
  const passed = passedReasons(line.jobs);
  return {
    kind: "machines" as const,
    machines: await waitedMachines(env, db, jobs, line.machineIds, now),
    ...(passed && { passed }),
  };
}

/**
 * Why the steps besides Self-hosted couldn't take the jobs in line, each in the words of the newest
 * job it passed on. Steps the relay set no label for come last. Undefined when no job says.
 */
function passedReasons(line: LineEntry[]): string[] | undefined {
  if (!line.some((job) => job.passed)) return undefined;
  const picks = line.flatMap(({ repo, passed = [] }) =>
    passed.map((skip) => ({ skip, repository: repo }) satisfies FailedPick),
  );
  const isUnset = ({ skip }: FailedPick) => skip?.reason === "not_configured";
  const sorted = [...picks.filter((pick) => !isUnset(pick)), ...picks.filter(isUnset)];
  const byStep = Map.groupBy(sorted, ({ skip }) => skip.key);
  return [...byStep]
    .flatMap(([provider, all]) => {
      const { reason } = all[0]!.skip;
      const same = all.filter(({ skip }) => skip.reason === reason);
      return unroutableCause({ kind: "routing", provider, reason }, same) ?? [];
    })
    .slice(0, MAX_REASONS);
}

/**
 * The full machines: connected ones by id, and runners added from GitHub by their own label. A job
 * can name a connected machine that went offline before it got there, so each is asked. `full` are
 * those the Router found full.
 */
async function waitedMachines(
  env: Env,
  db: Db,
  jobs: WaitingJob[],
  full: string[],
  now: Date,
): Promise<WaitedMachine[]> {
  const ids = [...full, ...jobs.flatMap((job) => job.machineId ?? [])];
  const labels = jobs.flatMap((job) => routingLabelFromLabels([job.label]) ?? []);
  if (ids.length + labels.length === 0) return [];
  const { machine: m, workflowJob: j, jobTiming: t } = schema;
  const since = now.getTime() - IDLE_MS;
  // Each lookup is a seek: the machine by its id or label, and its jobs by its own indexes.
  const rows = await db.all<{
    machineId: string;
    machine: string;
    source: string;
    cliVersion: string | null;
    macAppVersion: string | null;
    ranLately: number;
  }>(sql`
    select ${m.id} as "machineId", ${m.name} as machine, ${m.source} as source,
      ${m.cliVersion} as "cliVersion", ${m.macAppVersion} as "macAppVersion",
      exists (select 1 from ${j} where ${j.machineId} = ${m.id} and ${j.status} = 'in_progress')
        or exists (select 1 from ${t} where ${t.machineId} = ${m.id} and ${t.completedAt} >= ${since})
        as "ranLately"
    from ${m}
    where ${m.id} in (select value from json_each(${JSON.stringify(ids)}))
      or ${m.routingLabel} in (select value from json_each(${JSON.stringify(labels)}))
    order by ${m.name}`);
  const machines = await Promise.all(
    rows.map(async (row): Promise<WaitedMachine[]> => {
      const shown = {
        machineId: row.machineId,
        machine: row.machine,
        update: !row.cliVersion || isNewerVersion(CLEARS_STUCK_JOBS, row.cliVersion),
        app: row.macAppVersion !== null,
      };
      if (row.source !== "connect") return [{ ...shown, state: "busy" }];
      const status = await env.MACHINE_LINK.getByName(row.machineId)
        .status()
        .catch(() => null);
      if (!status?.online || !(full.includes(row.machineId) || status.running >= status.slots))
        return [];
      if (row.ranLately) return [{ ...shown, state: "busy" }];
      // One that just connected may not have had time to run a job, or only lost its connection.
      const settled = status.connectedAt !== null && status.connectedAt < since;
      return [{ ...shown, state: settled ? "stuck" : "quiet" }];
    }),
  );
  return machines.flat();
}
