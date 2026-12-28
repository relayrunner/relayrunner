/**
 * Jobs that failed on a repo's default branch, for the chats that ask for them (chat-channels.ts).
 * Every 15 minutes, each such chat gets one message with the ones it hasn't heard about. Nothing is
 * read for a workspace whose chats don't ask.
 */
import { eq, sql } from "drizzle-orm";
import { type Db, schema } from "../db/index.ts";
import type { Env } from "../env.ts";
import { type ChatChannel, chatChannels, sendToChannel } from "./chat-channels.ts";
import {
  claimFailedJobs,
  type FailedJob,
  purgeFailedJobClaims,
  releaseFailedJobs,
} from "./failed-job-claims.ts";

const LISTED = 5;
const table = schema.chatChannel;

export async function postFailedJobs(env: Env, db: Db, at: Date) {
  const now = at.getTime();
  const asking = await chatChannels(
    db,
    sql`${table.alerts} like '%"failed-jobs"%' and ${table.pausedAt} is null`,
  );
  const posted = await Promise.allSettled(asking.map((row) => postTo(env, db, row, now)));
  await purgeFailedJobClaims(db, now);
  const failed = posted.find((each) => each.status === "rejected");
  if (failed) throw failed.reason;
}

async function postTo(env: Env, db: Db, row: ChatChannel, now: number) {
  const [workspace] = await db
    .select({ name: schema.workspace.name })
    .from(schema.workspace)
    .where(eq(schema.workspace.id, row.workspaceId));
  if (!workspace) return;
  const jobs = await claimFailedJobs(db, row, now);
  if (!jobs.length) return;
  const sent = await sendToChannel(env, db, row, failedJobsText(workspace.name, jobs));
  if (!sent.ok) await releaseFailedJobs(db, row.id, jobs);
}

function failedJobsText(workspace: string, jobs: FailedJob[]) {
  const more = jobs.length - LISTED;
  return [
    `[${workspace}] ${jobs.length === 1 ? "1 job" : `${jobs.length} jobs`} failed on the default branch`,
    ...jobs
      .slice(0, LISTED)
      .map(
        (job) =>
          `${job.repository} (${job.branch}): ${job.workflow ? `${job.workflow} / ` : ""}${job.name}\nhttps://github.com/${job.repository}/actions/runs/${job.runId}/job/${job.id}`,
      ),
    ...(more > 0 ? [`and ${more} more`] : []),
  ].join("\n\n");
}
