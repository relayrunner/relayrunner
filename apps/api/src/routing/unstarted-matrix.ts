// A matrix routed with `count` (src/routing/relay-batch.ts) whose legs GitHub never started. Each
// leg reads its runner by its index, so a matrix with more legs than `count` has a leg with no
// `runs-on`. GitHub then fails the run and starts none of the matrix: the run lists no job for it
// and has no annotation, so nothing says what went wrong. The finished run is the only sign: it
// failed, none of its jobs did, and the legs the relay routed aren't there.
//
// Kept as a `job.matrix_unstarted` entry in the Activity log, which the Router page's job reads too.
//
// Database cost: one read of the attempt's route decisions (by repo and run) per failed run. Only a
// failed run that routed a matrix with `count` and has no failed job goes on to ask GitHub for its
// jobs and write.
import type { AutoJobRow, UnstartedMatrix } from "@relayrunner/api-types";
import type { WebhookMessage } from "@relayrunner/github-webhooks";
import { and, desc, eq, gte, isNotNull, sql } from "drizzle-orm";
import { createDb, type Db, schema } from "../db/index.ts";
import type { Env } from "../env.ts";
import { type AttemptJob, attemptJobs } from "../github/actions-api.ts";
import { appInstallationToken } from "../github/github-app.ts";
import { recordEvent } from "../ingest/activity-log.ts";
import { log } from "../log.ts";

const events = schema.activityEvent;
const decisions = schema.routeDecision;

type WorkflowRunMessage = Extract<WebhookMessage, { event: "workflow_run" }>;

/** An entry with `count` in a relay's `jobs`: its name, and the runner each leg got. */
interface RoutedMatrix {
  name: string;
  runners: string[];
}

// A leg's decision is named `<job id>:<entry> (<leg>)` (legName); an entry without `count` has no leg.
const LEG = /:(.+) \(\d+\)$/;

/** The matrices an attempt's relays routed with `count`, from its route decisions. */
export function routedMatrices(picks: { pickJobId: string | null; runner: string | null }[]) {
  const matrices = new Map<string, RoutedMatrix>();
  for (const { pickJobId, runner } of picks) {
    const name = pickJobId?.match(LEG)?.[1];
    if (!name || !runner) continue;
    const matrix = matrices.get(name) ?? { name, runners: [] };
    matrix.runners.push(runner);
    matrices.set(name, matrix);
  }
  return [...matrices.values()];
}

// GitHub names a leg `test (a, b)`, and a job in a called workflow `ci / test (a, b)`.
const isLegOf = (job: string, name: string) => {
  const own = job.split(" / ").at(-1)!;
  return own === name || own.startsWith(`${name} (`);
};

/**
 * The matrices of a failed run that GitHub never started, from the run's jobs. None when a job
 * failed or was cancelled, since that explains the run. Legs with a `name:` of their own don't carry
 * their entry's name, so in a run with several matrices, one is left out when a job no entry
 * explains ran on its runner. A run's only matrix is the one that failed it either way.
 */
export function unstartedMatrices(
  matrices: RoutedMatrix[],
  jobs: Pick<AttemptJob, "name" | "conclusion" | "labels">[],
) {
  if (jobs.some(({ conclusion }) => conclusion !== "success" && conclusion !== "skipped"))
    return [];
  const unexplained = jobs.filter((job) => !matrices.some(({ name }) => isLegOf(job.name, name)));
  return matrices.filter(
    ({ name, runners }) =>
      !jobs.some((job) => isLegOf(job.name, name)) &&
      (matrices.length === 1 ||
        !unexplained.some((job) => job.labels.some((label) => runners.includes(label)))),
  );
}

/** On a run's `completed` webhook: logs the matrices it routed that GitHub never started. */
export async function noteUnstartedMatrices(env: Env, message: WorkflowRunMessage) {
  const { run, repository, installationId } = message;
  if (message.action !== "completed" || run.conclusion !== "failure" || !installationId) return;
  const db = createDb(env.DB);
  const picks = await db
    .select({
      workspaceId: decisions.workspaceId,
      pickJobId: decisions.pickJobId,
      runner: decisions.runner,
    })
    .from(decisions)
    .where(
      and(
        eq(decisions.repositoryId, repository.id),
        eq(decisions.runId, run.id),
        eq(decisions.runAttempt, run.runAttempt),
        isNotNull(decisions.runner),
      ),
    );
  const matrices = routedMatrices(picks);
  if (matrices.length === 0) return;
  // From GitHub: a failed job's own webhook can come after the run's.
  const token = await appInstallationToken(env, installationId);
  const jobs = await attemptJobs(token, repository.fullName, run.id, run.runAttempt);
  const unstarted = unstartedMatrices(matrices, jobs);
  if (unstarted.length === 0) return;
  const { workspaceId } = picks[0]!;
  // A redelivered webhook finds the run already logged.
  const [logged] = await db
    .select({ id: events.id })
    .from(events)
    .where(
      and(
        eq(events.workspaceId, workspaceId),
        eq(events.type, "job.matrix_unstarted"),
        sql`json_extract(${events.data}, '$.runId') = ${run.id}`,
        sql`json_extract(${events.data}, '$.runAttempt') = ${run.runAttempt}`,
      ),
    )
    .limit(1);
  if (logged) return;
  await recordEvent(db, {
    type: "job.matrix_unstarted",
    workspaceId,
    data: {
      repository: repository.fullName,
      repositoryId: repository.id,
      runId: run.id,
      runAttempt: run.runAttempt,
      workflow: run.workflowName,
      workflowPath: run.workflowPath?.split("@")[0] ?? null,
      jobs: unstarted.map(({ name, runners }) => ({ name, count: runners.length })),
    },
  });
  log.info("pick.matrix_unstarted", "GitHub never started a routed matrix", {
    workspaceId,
    repo: repository.fullName,
    runId: run.id,
    runAttempt: run.runAttempt,
    jobs: unstarted.length,
  });
}

// The newest entries read for the Router page. A job's older ones never show.
const MAX_READ = 200;

/**
 * Which of the Router page's jobs GitHub didn't start in their last run, by job id. A pick of the
 * job after that means it ran again, so the entry no longer shows.
 */
export async function lastUnstarted(db: Db, workspaceId: string, jobs: AutoJobRow[]) {
  const found = new Map<number, UnstartedMatrix>();
  if (jobs.length === 0) return found;
  const oldest = Math.min(...jobs.map((job) => job.lastSeenAt));
  const rows = await db
    .select({ data: events.data, occurredAt: events.occurredAt })
    .from(events)
    .where(
      and(
        eq(events.workspaceId, workspaceId),
        eq(events.type, "job.matrix_unstarted"),
        gte(events.occurredAt, new Date(oldest)),
      ),
    )
    .orderBy(desc(events.occurredAt))
    .limit(MAX_READ);
  for (const row of rows) {
    const data = row.data as {
      repositoryId: number;
      runId: number;
      runAttempt: number;
      workflow: string | null;
      workflowPath: string | null;
      jobs: { name: string; count: number }[];
    };
    for (const { name, count } of data.jobs) {
      const job = jobs.find(
        (each) =>
          each.repositoryId === data.repositoryId &&
          each.relayJob === `relay-${name}` &&
          (each.workflowPath === data.workflowPath || each.workflowPath === data.workflow) &&
          each.lastSeenAt <= row.occurredAt.getTime(),
      );
      if (job && !found.has(job.id))
        found.set(job.id, { count, runId: data.runId, runAttempt: data.runAttempt });
    }
  }
  return found;
}
