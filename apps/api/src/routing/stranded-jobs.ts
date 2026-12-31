// Jobs sent to a connected machine that never started there. GitHub hands a queued job to a runner
// with its `rr-<id>` label, and only the runner minted for the route has that label, so when the
// machine drops (quit, sleep, Wi-Fi, crash) or its runner fails to start, the job would sit queued
// for GitHub's 24 hours. Instead it goes back in the Router's line for another runner on the same
// label (MachineLink notices, Router.requeueSent puts it back), and a job no machine can take ends
// with the reason (StrandedJob), so the run finishes and automatic retries can pick again.

import { and, eq, isNull, ne, or, sql } from "drizzle-orm";
import { type Db, schema } from "../db/index.ts";
import { workflowJobStatus } from "../github/actions-api.ts";
import { startedJobStatus } from "../ingest/jobs.ts";
import { routeLabel, sameJobName } from "./labels.ts";

// How long a machine may be gone before a job sent to it and not yet started goes elsewhere. A
// deploy reconnects every machine within seconds, and a short Wi-Fi drop keeps the runner itself
// connected to GitHub, so neither moves a job.
export const LOST_GRACE_MS = 60_000;
// How many times one job goes back in line before it ends instead, so a machine whose runner
// always fails can't bounce it forever.
export const MAX_REQUEUES = 2;
// How long a queued job waits with no machine online that could take it before it ends. Machines
// that are only full keep it waiting, like any job for a busy self-hosted runner.
export const NO_MACHINE_GIVE_UP_MS = 5 * 60_000;
// How long a job sent to an idle runner added from GitHub may stay queued on that runner's own
// label before it moves to a later step (Router.checkAdded), and how often it's checked.
export const NOT_STARTED_MS = 5 * 60_000;
export const ADDED_CHECK_MS = 60_000;
// How many times a job is tried, when GitHub fails or doesn't hand StrandedJob the job: by
// Router.checkAddedJob for one on an added runner, else by StrandedJob itself.
export const MAX_END_TRIES = 3;

// `not_routable`: a re-run job came back on its run's own `rr-<id>` label, but the Router can't
// route it again (no earlier pick it can use, or no machine whose labels and sharing allow it), so
// nothing would ever take it (src/ingest/webhook-queue.ts dispatchRoute).
// `orphaned`: a job still queued on its run's own `rr-<id>` label that the Router no longer has in
// hand, so nothing would ever take it (src/routing/orphaned-jobs.ts, the */15 sweep).
// `paused`: a job queued on a runner added from GitHub (its own `rr-runner-` label) when someone
// paused the runner, before it started there (Router.runnerPaused, webhook-queue.ts trackRunnerJob).
// `not_started`: a job sent to a runner added from GitHub that was idle, still queued on its
// `rr-runner-` label because the runner took another job first or went offline, while a later step
// could take it (Router.checkAdded).
// `shared_relay`: a `not_routable` or `orphaned` job that isn't the only one in its run on its label.
// The label's one runner went to another job (endReason).
//
// A job ended for any other reason has its relay re-run once its run finishes (ProviderTakeover), so
// it picks a runner again.
export type StrandedReason =
  | "no_machine"
  | "runner_failed"
  | "not_routable"
  | "orphaned"
  | "paused"
  | "not_started"
  | "shared_relay";

// The error the ended job shows on its run. Retries read it back (strandedReason) as a runner failure:
// a retry re-runs the run's relay, which picks a runner again, so it doesn't hit the same dead end.
const ENDED: Record<Exclude<StrandedReason, "shared_relay">, string> = {
  no_machine: "No machine that can take this job was online for 5 minutes, so it stopped waiting.",
  runner_failed: "This job's runner failed to start on the machines it was sent to.",
  not_routable: "RelayRunner couldn't route this job again.",
  orphaned: "RelayRunner lost track of this job before a runner took it.",
  paused: "The runner this job was sent to was paused before the job started.",
  not_started: "The runner this job was sent to didn't start it within 5 minutes.",
};

// "Re-run failed jobs" reuses the run's old relay pick, while "Re-run all jobs" runs the relay again
// so it picks a runner that can take the job now.
const RECOVER =
  'To recover, use "Re-run all jobs" so the relay picks a new runner. "Re-run failed jobs" can hit the same problem.';
const RERUNS =
  "Once the run finishes, RelayRunner re-runs the relay to pick another runner, so you don't need to do anything.";

// Jobs that share a relay need a workflow change instead.
const SHARED_RELAY =
  "Several jobs in this run share one relay's output, but the runner it picked takes only one job. Give each job its own relay. For a matrix, see https://relayrunner.dev/docs/reference/troubleshooting#only-the-first-job-ran";

/** The error a job ends with. `rerun`: its relay is re-run once the run finishes. */
export const strandedMessage = (reason: StrandedReason, rerun = false) =>
  reason === "shared_relay" ? SHARED_RELAY : `${ENDED[reason]} ${rerun ? RERUNS : RECOVER}`;

// How messages earlier versions wrote start, so retries still recognize jobs ended before the wording
// changed.
const EARLIER: [StrandedReason, string][] = [
  ["no_machine", "No machine could take this job."],
  [
    "not_started",
    "The runner this job was sent to didn't start it within 5 minutes, so RelayRunner ended it",
  ],
];

/**
 * Why a job ended here because no runner could take it, from GitHub's annotations on it. Null when
 * they don't say it did.
 */
export function strandedReason(messages: string[]): StrandedReason | null {
  const starts = [
    ...(Object.entries(ENDED) as [StrandedReason, string][]),
    ...EARLIER,
    ["shared_relay", SHARED_RELAY] as const,
  ];
  const said = starts.find(([, start]) => messages.some((message) => message.startsWith(start)));
  return said?.[0] ?? null;
}

/**
 * Whether a job ended for this reason should try another runner first. The Router losing track of a
 * job, or jobs sharing a relay, says nothing about the runner it was meant for.
 */
export const runnerAtFault = (reason: StrandedReason) =>
  !["not_routable", "orphaned", "shared_relay"].includes(reason);

/**
 * Whether a job is still waiting for a runner: not started by its webhooks, and queued as GitHub
 * has it now. GitHub is only asked when the webhooks haven't said it started.
 */
export async function jobStillQueued(
  db: Db,
  token: () => Promise<string>,
  repo: string,
  jobId: number,
): Promise<boolean> {
  if (await startedJobStatus(db, jobId)) return false;
  return (await workflowJobStatus(await token(), repo, jobId)) === "queued";
}

/**
 * Why a job really ended, read once its run's other jobs are stored: `shared_relay` when the Router
 * had no runner for it and another job of the same attempt is on its label. GitHub can hand the
 * StrandedJob any job on the label, so this has to be true of each of them. A skipped job never
 * needed a runner.
 */
export async function endReason(
  db: Db,
  work: { routeId: string; jobId: number; reason: StrandedReason },
): Promise<StrandedReason> {
  if (work.reason !== "not_routable" && work.reason !== "orphaned") return work.reason;
  const table = schema.workflowJob;
  const [job] = await db
    .select({
      repositoryId: table.repositoryId,
      runId: table.runId,
      runAttempt: table.runAttempt,
    })
    .from(table)
    .where(eq(table.id, work.jobId))
    .limit(1);
  if (!job) return work.reason;
  const [other] = await db
    .select({ id: table.id })
    .from(table)
    .where(
      and(
        eq(table.runId, job.runId),
        eq(table.kind, "job"),
        eq(table.repositoryId, job.repositoryId),
        eq(table.runAttempt, job.runAttempt),
        ne(table.id, work.jobId),
        or(isNull(table.conclusion), ne(table.conclusion, "skipped")),
        sql`lower(${table.labels}) like ${`%"${routeLabel(work.routeId)}"%`}`,
      ),
    )
    .limit(1);
  return other ? "shared_relay" : work.reason;
}

/**
 * The StrandedJob that ends a route's job. By route and job, so a later attempt's re-run on the
 * same label (a new job id) can be ended too, while a redelivered webhook for the same job can't
 * end it twice. `tries` past the first names another one, for a job the last one couldn't end.
 */
export function strandedJobName(routeId: string, jobId: number, tries = 1) {
  return tries > 1 ? `${routeId}:${jobId}:${tries}` : `${routeId}:${jobId}`;
}

/** What StrandedJob needs to know of the job its runner took to re-run its relay. */
export interface TakenJob {
  id: number;
  name: string;
  workflow: string | null;
  repo: string;
  repositoryId: number;
  runId: number;
  runAttempt: number;
}

/**
 * The job a StrandedJob's runner took. GitHub can hand it any job on the label, and an added
 * runner's label can have jobs of several runs, so the claimed job's own run and name decide. Null
 * when it isn't stored yet, or its name fits several.
 */
export async function takenJob(
  db: Db,
  { jobId, label }: { jobId: number; label: string },
  claimed: { runId: number; runAttempt: number; name: string } | null,
): Promise<TakenJob | null> {
  const table = schema.workflowJob;
  const jobs = await db
    .select({
      id: table.id,
      name: table.name,
      workflow: table.workflowName,
      repo: table.repositoryFullName,
      repositoryId: table.repositoryId,
      runId: table.runId,
      runAttempt: table.runAttempt,
    })
    .from(table)
    .where(
      claimed
        ? and(
            eq(table.runId, claimed.runId),
            eq(table.kind, "job"),
            eq(table.runAttempt, claimed.runAttempt),
            sql`lower(${table.labels}) like ${`%"${label.toLowerCase()}"%`}`,
          )
        : eq(table.id, jobId),
    );
  const named = claimed ? jobs.filter((job) => sameJobName(claimed.name, job.name)) : jobs;
  const [job, ...others] = named;
  return job && others.length === 0 ? job : null;
}

const STRANDED_RUNNER_PREFIX = "relayrunner-end-";

export function strandedRunnerName(routeId: string) {
  return `${STRANDED_RUNNER_PREFIX}${routeId}`;
}

/** Whether a runner is one a StrandedJob registered to end a job. */
export const isStrandedRunner = (name: string) => name.startsWith(STRANDED_RUNNER_PREFIX);
