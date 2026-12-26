// A matrix routed with `count` (src/routing/relay-batch.ts) whose legs GitHub never started. Each
// leg reads its runner by its index, so a matrix with more legs than `count` has a leg with no
// `runs-on`. GitHub then fails the run and starts none of the matrix: the run lists no job for it
// and has no annotation, so nothing says what went wrong. The finished run is the only sign: it
// failed, none of its jobs did, and the legs the relay routed aren't there.
//
// Kept as a `job.matrix_unstarted` entry in the Activity log, which the Router page's job reads too.
//
// Database cost: one read of the attempt's route decisions (by repo and run) per failed run. One that
// routed a matrix with `count` reads its jobs and earlier entries too, and only one with no failed
// job recorded asks GitHub for its jobs and writes.
import type { ActivityEvent } from "@relayrunner/activity";
import type { AutoJobRow, UnstartedMatrix } from "@relayrunner/api-types";
import type { WebhookMessage } from "@relayrunner/github-webhooks";
import { and, desc, eq, gte, isNotNull, lte, notInArray, sql } from "drizzle-orm";
import { createDb, type Db, schema } from "../db/index.ts";
import type { Env } from "../env.ts";
import { type AttemptJob, attemptJobs } from "../github/actions-api.ts";
import { appInstallationToken } from "../github/github-app.ts";
import { recordEvent } from "../ingest/activity-log.ts";
import { log } from "../log.ts";
import { splitLeg } from "../reports/job-estimates.ts";
import { entryOfLeg } from "./relay-batch.ts";

const events = schema.activityEvent;
const decisions = schema.routeDecision;
const jobs = schema.jobTiming;

type UnstartedEvent = Extract<ActivityEvent, { type: "job.matrix_unstarted" }>;
type WorkflowRunMessage = Extract<WebhookMessage, { event: "workflow_run" }>;

/** An entry with `count` in a relay's `jobs`: its name, and the runner each leg got. */
interface RoutedMatrix {
  name: string;
  runners: string[];
}

/** The matrices an attempt's relays routed with `count`, from its route decisions. */
export function routedMatrices(picks: { pickJobId: string | null; runner: string | null }[]) {
  // By relay too: two relays can each have an entry of the same name.
  const matrices = new Map<string, RoutedMatrix>();
  for (const { pickJobId, runner } of picks) {
    // `<relay job id>:<leg name>`; a relay that routed one job has no leg name.
    const [relay, leg] = pickJobId?.split(":") ?? [];
    const name = leg && entryOfLeg(leg);
    if (!name || !runner) continue;
    const key = `${relay}:${name}`;
    const matrix = matrices.get(key) ?? { name, runners: [] };
    matrix.runners.push(runner);
    matrices.set(key, matrix);
  }
  return [...matrices.values()];
}

// GitHub names a leg `test (a, b)`, and a job in a called workflow `ci / test (a, b)`.
const isLegOf = (job: string, name: string) => splitLeg(job)[0].split(" / ").at(-1) === name;

/**
 * The matrices of a failed run that GitHub never started, from the run's jobs. None when a job
 * failed or was cancelled, since that explains the run. Legs with a `name:` of their own don't carry
 * their entry's name, so a matrix is left out when as many jobs that no entry explains ran on its
 * runners as it has legs.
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
      unexplained.filter((job) => job.labels.some((label) => runners.includes(label))).length <
        runners.length,
  );
}

/**
 * On a run's `completed` webhook: logs the matrices it routed that GitHub never started. A failure
 * is only logged: the entry explains the run, and the webhook has more to do.
 */
export async function noteUnstartedMatrices(env: Env, message: WorkflowRunMessage) {
  try {
    await findUnstarted(env, message);
  } catch (error) {
    log.warn("pick.matrix_unchecked", "couldn't check a failed run for unstarted matrices", {
      repo: message.repository.fullName,
      runId: message.run.id,
      runAttempt: message.run.runAttempt,
      error: String(error),
    });
  }
}

async function findUnstarted(env: Env, message: WorkflowRunMessage) {
  const { run, repository, installationId } = message;
  if (message.action !== "completed" || run.conclusion !== "failure" || !installationId) return;
  const db = createDb(env.DB);
  // "Re-run failed jobs" keeps the relay of an earlier attempt, and with it that attempt's picks.
  const attempts = await db
    .select({
      workspaceId: decisions.workspaceId,
      pickJobId: decisions.pickJobId,
      runner: decisions.runner,
      runAttempt: decisions.runAttempt,
      createdAt: decisions.createdAt,
    })
    .from(decisions)
    .where(
      and(
        eq(decisions.repositoryId, repository.id),
        eq(decisions.runId, run.id),
        lte(decisions.runAttempt, run.runAttempt),
        isNotNull(decisions.runner),
      ),
    );
  const newest = Math.max(...attempts.map((pick) => pick.runAttempt));
  const picks = attempts.filter((pick) => pick.runAttempt === newest);
  const matrices = routedMatrices(picks);
  if (matrices.length === 0) return;
  const { workspaceId } = picks[0]!;
  const [[failed], [logged]] = await Promise.all([
    db
      .select({ id: jobs.id })
      .from(jobs)
      .where(
        and(
          eq(jobs.repositoryId, repository.id),
          eq(jobs.runId, run.id),
          eq(jobs.runAttempt, run.runAttempt),
          notInArray(jobs.conclusion, ["success", "skipped"]),
        ),
      )
      .limit(1),
    // A redelivered webhook finds the run already logged.
    db
      .select({ id: events.id })
      .from(events)
      .where(
        and(
          eq(events.workspaceId, workspaceId),
          eq(events.type, "job.matrix_unstarted"),
          sql`cast(json_extract(${events.data}, '$.runId') as bigint) = ${run.id}`,
          sql`cast(json_extract(${events.data}, '$.runAttempt') as bigint) = ${run.runAttempt}`,
        ),
      )
      .limit(1),
  ]);
  if (failed || logged) return;
  // From GitHub too: a failed job's own webhook can come after the run's.
  const token = await appInstallationToken(env, installationId);
  const unstarted = unstartedMatrices(
    matrices,
    await attemptJobs(token, repository.fullName, run.id, run.runAttempt),
  );
  if (unstarted.length === 0) return;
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
      routedAt: Math.max(...picks.map((pick) => pick.createdAt.getTime())),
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
 * Which of the Router page's jobs have a matrix GitHub didn't start, by job id. A pick of the job
 * after that means it ran again, on any branch, so the entry no longer shows.
 */
export async function lastUnstarted(db: Db, workspaceId: string, autoJobs: AutoJobRow[]) {
  const found = new Map<number, UnstartedMatrix>();
  if (autoJobs.length === 0) return found;
  const oldest = Math.min(...autoJobs.map((job) => job.lastSeenAt));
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
    const data = row.data as UnstartedEvent["data"];
    for (const { name, count } of data.jobs) {
      const job = autoJobs.find(
        (each) =>
          each.repositoryId === data.repositoryId &&
          each.relayJob === `relay-${name}` &&
          (each.workflowPath === data.workflowPath || each.workflowPath === data.workflow) &&
          each.lastSeenAt <= data.routedAt,
      );
      if (job && !found.has(job.id))
        found.set(job.id, { count, runId: data.runId, runAttempt: data.runAttempt });
    }
  }
  return found;
}
