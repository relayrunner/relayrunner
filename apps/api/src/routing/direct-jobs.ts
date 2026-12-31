// A job that names a runner's label itself (`runs-on: blacksmith-2vcpu-ubuntu-2404`), in a run whose
// relay sent another job to that label. A stuck one isn't a takeover's to end, since no re-run of the
// relay would move it. What's stored of the run can show it's one before it's claimed (namedLabelItself).
// Otherwise only its own message can, once it is (Sender.direct in retries.ts).
import { and, eq, lte, or } from "drizzle-orm";
import { createDb, schema } from "../db/index.ts";
import type { Env } from "../env.ts";
import { log } from "../log.ts";
import { isTakeoverRunner } from "./labels.ts";
import { nativeCheckJobs } from "./native-check-jobs.ts";
import { takeoverName } from "./provider-takeover.ts";

const table = schema.workflowJob;

interface QueuedJob {
  jobId: number;
  jobName: string;
  repositoryId: number;
  runId: number;
  runAttempt: number;
  // When GitHub queued the job (epoch ms).
  queuedAt: number;
}

/**
 * Whether what's stored of a job's run shows that no relay sent it to its label. GitHub only creates a
 * job once the jobs it needs are done, so none did when it queued before any relay of the run started.
 * A re-run gives a job a new id and a later time, so its first attempt's time counts, and so does what
 * the takeover that claimed an earlier attempt read in its message. False when that can't be told.
 * A native check isn't a relay, so when it started doesn't count.
 *
 * Database cost: one read of the run's relays and of the attempts with the job's name, and one of its
 * native checks.
 */
export async function namedLabelItself(env: Env, job: QueuedJob): Promise<boolean> {
  const db = createDb(env.DB);
  const [rows, checks] = await Promise.all([
    db
      .select({
        id: table.id,
        kind: table.kind,
        runAttempt: table.runAttempt,
        runnerName: table.runnerName,
        createdAt: table.githubCreatedAt,
        startedAt: table.startedAt,
      })
      .from(table)
      .where(
        and(
          eq(table.repositoryId, job.repositoryId),
          eq(table.runId, job.runId),
          lte(table.runAttempt, job.runAttempt),
          or(eq(table.kind, "pick"), eq(table.name, job.jobName)),
        ),
      ),
    nativeCheckJobs(db, job.repositoryId, job.runId),
  ]);
  const checkIds = new Set(checks.map((check) => check.id));
  const earlier = rows
    .filter((row) => row.kind === "job" && row.runAttempt < job.runAttempt)
    .sort((a, b) => a.runAttempt - b.runAttempt);
  // Several jobs of an attempt can share a name, and then an earlier one could be another job.
  if (new Set(earlier.map((row) => row.runAttempt)).size < earlier.length) return false;
  const [first] = earlier;
  const queuedAt = first ? first.createdAt.getTime() : job.queuedAt;
  const attempt = first?.runAttempt ?? job.runAttempt;
  const relays = rows.filter(
    (row) => row.kind === "pick" && row.runAttempt <= attempt && !checkIds.has(row.id),
  );
  if (
    relays.length > 0 &&
    relays.every((relay) => queuedAt < (relay.startedAt ?? relay.createdAt).getTime())
  )
    return true;
  const claimed = earlier.filter((row) => row.runnerName && isTakeoverRunner(row.runnerName));
  const answers = await Promise.all(claimed.map((row) => readAsDirect(env, row.id)));
  return answers.includes(true);
}

// Whether the takeover of an earlier attempt's job learned that it names its label itself.
async function readAsDirect(env: Env, jobId: number) {
  try {
    return await env.PROVIDER_TAKEOVER.getByName(takeoverName(jobId)).isDirect();
  } catch (error) {
    log.warn("takeover.earlier_unread", "takeover of a job's earlier attempt not read", {
      jobId,
      error,
    });
    return false;
  }
}
