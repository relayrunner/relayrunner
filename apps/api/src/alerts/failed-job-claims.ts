/**
 * Which failed jobs a chat still has to hear about (failed-jobs.ts). Each is claimed for the chat
 * before it's posted, so nothing that goes wrong after the post can send it twice. The claims, and
 * not a time the chat is told up to, say what's left, so a job or a run that's stored late still
 * goes out.
 */
import { and, eq, lt, sql } from "drizzle-orm";
import { type Db, isMissingTable, schema } from "../db/index.ts";
import { numbersIn } from "../db/values.ts";
import { FAILED, finishedIn, PICK } from "../reports/job-sql.ts";
import { HOUR_MS } from "../time.ts";
import type { ChatChannel } from "./chat-channels.ts";

// How long after it finished a failure can still be posted. A job whose `completed` webhook never
// came is stored within a few hours (src/ingest/unfinished-jobs.ts).
const LATE_MS = 6 * HOUR_MS;
// A run's last job can be stored a moment after the run is.
const SETTLE_MS = 20_000;
// How long a failure waits for the rest of its run, so one run is one message. A run longer than
// that, or whose `completed` webhook never came, doesn't hold it back.
const RUN_WAIT_MS = 30 * 60_000;

const claim = schema.chatFailedJob;
const timing = schema.jobTiming;
const run = schema.workflowRun;

export type FailedJob = {
  id: number;
  runId: number;
  repository: string;
  workflow: string | null;
  name: string;
  branch: string;
};

/**
 * Claims the jobs that failed on a default branch since the chat was added, and returns the ones no
 * other call claimed, oldest first. None before the table's migration. `withinMs` is how far back it
 * looks, and `whole` leaves out jobs whose run is still going.
 */
export async function claimFailedJobs(
  db: Db,
  row: Pick<ChatChannel, "id" | "workspaceId" | "createdAt">,
  now: number,
  { withinMs = LATE_MS, whole = false } = {},
): Promise<FailedJob[]> {
  const from = Math.max(row.createdAt.getTime(), now - withinMs);
  const ended = sql`((${run.status} = 'completed' and ${run.updatedAt} <= ${now - SETTLE_MS})
    or ${timing.completedAt} <= ${now - RUN_WAIT_MS})`;
  try {
    // A fork's branch can have the default branch's name, and only pull requests' events run on one.
    const jobs = await db.all<FailedJob>(sql`
      select ${timing.id} as id, ${timing.runId} as "runId",
        ${timing.repositoryFullName} as repository, ${timing.workflowName} as workflow,
        ${timing.name} as name, ${run.headBranch} as branch
      from ${timing}
      join ${run} on ${run.id} = ${timing.runId} and ${run.runAttempt} = ${timing.runAttempt}
        and ${run.installationId} = ${timing.installationId}
      where ${finishedIn(row.workspaceId, { from })} and ${FAILED} and not ${PICK}
        and ${run.headBranch} = ${run.defaultBranch} and ${run.event} not like 'pull_request%'
        ${whole ? sql`and ${ended}` : sql``}
        and not exists (select 1 from ${claim}
          where ${claim.channelId} = ${row.id} and ${claim.jobId} = ${timing.id})
      order by ${timing.completedAt}, ${timing.id}`);
    if (!jobs.length) return [];
    const claimed = await db.all<{ id: number }>(sql`
      insert into ${claim} (channel_id, job_id, created_at)
      select ${row.id}, value, ${now} from ${numbersIn(ids(jobs))} as jobs where true
      on conflict do nothing returning job_id as id`);
    const mine = new Set(claimed.map(({ id }) => id));
    return jobs.filter(({ id }) => mine.has(id));
  } catch (error) {
    if (isMissingTable(error)) return [];
    throw error;
  }
}

/** Gives back jobs the chat didn't take, for the next sweep. */
export async function releaseFailedJobs(db: Db, channelId: string, jobs: FailedJob[]) {
  await db
    .delete(claim)
    .where(and(eq(claim.channelId, channelId), sql`${claim.jobId} in ${numbersIn(ids(jobs))}`));
}

/** Drops the claims on jobs too old to be found again. */
export async function purgeFailedJobClaims(db: Db, now: number) {
  try {
    await db.delete(claim).where(lt(claim.createdAt, new Date(now - 2 * LATE_MS)));
  } catch (error) {
    if (!isMissingTable(error)) throw error;
  }
}

const ids = (jobs: FailedJob[]) => JSON.stringify(jobs.map(({ id }) => id));
