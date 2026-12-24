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
import type { HostedProviderId } from "@relayrunner/providers";
import { RUNNER_LABELS } from "@relayrunner/runner-order";
import { sql } from "drizzle-orm";
import { type Db, schema } from "../db/index.ts";
import type { LineEntry } from "../durable-objects/router.ts";
import type { Env } from "../env.ts";
import { workflowJobState } from "../github/actions-api.ts";
import { appInstallationToken } from "../github/github-app.ts";
import { isPoolLabel, routingLabelFromLabels } from "../github/github-runners.ts";
import { log } from "../log.ts";
import {
  type HealthAlert,
  type Outcome,
  recordSweep,
  type WorkspaceAlert,
} from "../operator/health-issues.ts";
import { stepKeyOf } from "../providers/catalog/cloud-providers.ts";
import { unroutableCause } from "../reports/unroutable-cause.ts";
import { routeIdFromLabels } from "../routing/routing.ts";
import { DAY_MS, HOUR_MS } from "../time.ts";
import { mostCommon } from "./most-common.ts";

const WAITED_MS = 30 * 60_000;
const MIN_JOBS = 3;
const ONE_JOB_MS = 2 * HOUR_MS;
/** A full machine that ran no job for this long may be counting jobs that never started. */
const IDLE_MS = 30 * 60_000;
/** The first CLI that stops a runner whose job went elsewhere, so it can't stay full by itself. */
const CLEARS_STUCK_JOBS = "0.40.0";
/** The longest-waiting jobs GitHub is asked about per workspace. */
const CONFIRMED = 5;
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
  /** The connected machine it was sent to, when it hasn't started there. */
  machineId: string | null;
  since: number;
};

/**
 * Every routed job queued for WAITED_MS or longer, the longest first. A job's wait starts when its
 * workflow_job row was last written: its `queued` webhook, so time spent on an approval or a
 * concurrency group doesn't count, or when a machine was last given it.
 *
 * Database cost: named, because without fresh statistics SQLite may scan all of job_timing instead,
 * job_timing_unfinished_idx holds only jobs that haven't finished. The rest are lookups by key per
 * job in it.
 */
export function waitingJobsQuery(now: number) {
  const { jobTiming: t, workflowJob: j, workspace: w, routeDecision: d } = schema;
  return sql`
    select ${j.id} as id, ${w.id} as workspaceId, ${j.installationId} as installationId,
      ${j.repositoryFullName} as repo, ${j.labels} ->> 0 as label, ${j.machineId} as machineId,
      ${j.updatedAt} as since
    from ${t} indexed by job_timing_unfinished_idx cross join ${j} cross join ${w}
    where ${t.completedAt} is null
      and ${t.createdAt} >= ${now - DAY_MS} and ${t.createdAt} <= ${now - WAITED_MS}
      and ${j.id} = ${t.id} and ${j.kind} = 'job' and ${j.status} = 'queued'
      and ${j.runnerName} is null and ${j.updatedAt} <= ${now - WAITED_MS}
      and json_array_length(${j.labels}) = 1
      and ${w.installationId} = ${j.installationId}
      and exists (select 1 from ${d} where ${d.repositoryId} = ${j.repositoryId}
        and ${d.runId} = ${j.runId} and ${d.runner} = ${j.labels} ->> 0)
    order by ${j.updatedAt}`;
}

async function waitingJobs(db: Db, now: number) {
  const rows = await db.all<WaitingJob>(waitingJobsQuery(now));
  return Map.groupBy(rows, (row) => row.workspaceId);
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
        const queued = await stillQueued(env, jobs.slice(0, CONFIRMED));
        return isLong(queued, at) ? [{ key, kind: "long-waits", error: "long waits" }] : [];
      } catch (error) {
        log.warn("sweep.long_waits_not_confirmed", "long waits not checked with GitHub", {
          workspaceId,
          error,
        });
        unread.add(key);
        return [];
      }
    }),
  );
  await recordSweep(db, ["long-waits"], outcomes.flat(), unread, now);
}

/** The jobs GitHub still has queued. They're one workspace's, so one installation's. */
async function stillQueued(env: Env, jobs: WaitingJob[]) {
  const token = await appInstallationToken(env, jobs[0]!.installationId);
  const states = await Promise.all(jobs.map((job) => workflowJobState(token, job.repo, job.id)));
  return jobs.filter((_, i) => states[i]?.status === "queued");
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
    due.map(async ({ key, reminder }) => {
      const workspaceId = key.slice(PREFIX.length);
      const jobs = waiting.get(workspaceId);
      // They all started since the check.
      if (!jobs) return [];
      return [{ workspaceId, reminder, problem: await waitingProblem(env, db, jobs, now) }];
    }),
  );
  return found.flat();
}

/** What the email says: about the runners most of the jobs wait for, counting the others. */
async function waitingProblem(env: Env, db: Db, jobs: WaitingJob[], now: Date) {
  const [[step, main]] = [...Map.groupBy(jobs, (job) => waitedStep(job.label))].sort(
    (a, b) => b[1].length - a[1].length,
  ) as [[ReturnType<typeof waitedStep>, WaitingJob[]]];
  return {
    kind: "jobs-waiting" as const,
    count: main.length,
    waitedMs: now.getTime() - main[0]!.since,
    repos: mostCommon(main.map((job) => job.repo)).slice(0, 2),
    others: jobs.length - main.length,
    waitingFor:
      step === "machine"
        ? await machineWait(env, db, main, now)
        : { kind: "provider" as const, name: step && RUNNER_LABELS[step] },
  };
}

/** The runner order step a label belongs to, or null for a label no step knows. */
function waitedStep(label: string): "machine" | "github" | HostedProviderId | null {
  const labels = [label];
  if (routeIdFromLabels(labels) || routingLabelFromLabels(labels) || isPoolLabel(label))
    return "machine";
  return stepKeyOf(label);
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
  const ids = new Set([...line.machineIds, ...jobs.flatMap((job) => job.machineId ?? [])]);
  const labels = new Set(jobs.flatMap((job) => routingLabelFromLabels([job.label]) ?? []));
  const passed = passedReasons(line.jobs);
  return {
    kind: "machines" as const,
    machines: await waitedMachines(db, [...ids], [...labels], now),
    ...(passed && { passed }),
  };
}

/**
 * Why the steps besides Self-hosted couldn't take the jobs in line, each in the words of the newest
 * job it passed on. Undefined when no job says.
 */
export function passedReasons(line: LineEntry[]): string[] | undefined {
  const known = line.flatMap(({ repo, passed }) => (passed ? [{ repo, passed }] : []));
  if (known.length === 0) return undefined;
  const skips = known.flatMap(({ repo, passed }) => passed.map((skip) => ({ repo, skip })));
  return [...Map.groupBy(skips, ({ skip }) => skip.key)]
    .flatMap(([key, all]) => {
      const { reason } = all[0]!.skip;
      const same = all.filter(({ skip }) => skip.reason === reason);
      return (
        unroutableCause(
          { kind: "routing", provider: key, reason },
          same.map(({ repo, skip }) => ({ skip, repository: repo })),
        ) ?? []
      );
    })
    .slice(0, MAX_REASONS);
}

/** Connected machines by id and runners added from GitHub by their own label. */
async function waitedMachines(
  db: Db,
  ids: string[],
  labels: string[],
  now: Date,
): Promise<WaitedMachine[]> {
  if (ids.length + labels.length === 0) return [];
  const { machine: m, workflowJob: j, jobTiming: t } = schema;
  const since = now.getTime() - IDLE_MS;
  // Each lookup is a seek: the machine by its id or label, and its jobs by its own indexes.
  const rows = await db.all<{
    machineId: string;
    machine: string;
    source: string;
    connectedAt: number | null;
    cliVersion: string | null;
    macAppVersion: string | null;
    ranLately: number;
  }>(sql`
    select ${m.id} as machineId, ${m.name} as machine, ${m.source} as source,
      ${m.lastSeenAt} as connectedAt, ${m.cliVersion} as cliVersion,
      ${m.macAppVersion} as macAppVersion,
      exists (select 1 from ${j} where ${j.machineId} = ${m.id} and ${j.status} = 'in_progress')
        or exists (select 1 from ${t} where ${t.machineId} = ${m.id} and ${t.completedAt} >= ${since})
        as ranLately
    from ${m}
    where ${m.id} in (select value from json_each(${JSON.stringify(ids)}))
      or ${m.routingLabel} in (select value from json_each(${JSON.stringify(labels)}))
    order by ${m.name}`);
  return rows.map((row) => ({
    machineId: row.machineId,
    machine: row.machine,
    // last_seen_at is when it connected, and one that just did hasn't had time to run a job.
    stuck:
      row.source === "connect" &&
      !row.ranLately &&
      row.connectedAt !== null &&
      row.connectedAt < since,
    update: !row.cliVersion || isNewerVersion(CLEARS_STUCK_JOBS, row.cliVersion),
    app: row.macAppVersion !== null,
  }));
}
