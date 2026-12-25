// A backstop for jobs whose later webhooks never reached us. GitHub doesn't always deliver a job's
// `in_progress` or `completed` (a delivery outage, a lost retry), and nothing else ever tells us the
// job ended: its job_timing row stays open, so the Runners page shows it running (or queued) until
// the live list's one-day cutoff, and its spend is never counted. Every 15 minutes this asks GitHub
// for the jobs left open longer than UNFINISHED_AFTER_MS and saves the answer as the webhook
// would have.

import { copyToHistory } from "../history/copy-queue.ts";
import { toWebhookMessage, type WebhookMessage } from "@relayrunner/github-webhooks";
import { and, desc, eq, gt, isNull, lt } from "drizzle-orm";
import { createDb, type Db, schema } from "../db/index.ts";
import type { Env } from "../env.ts";
import { workflowJobPayload } from "../github/actions-api.ts";
import { appInstallationToken } from "../github/github-app.ts";
import { findInstallation } from "../github/installations.ts";
import { log } from "../log.ts";
import { recordJobTiming } from "./job-timings.ts";
import { recordJobStateFromGitHub } from "./jobs.ts";

type WorkflowJobMessage = Extract<WebhookMessage, { event: "workflow_job" }>;

// How long a job stays open before we ask GitHub about it, and how often we ask again while GitHub
// still has it going. Most jobs finish well inside an hour; a longer one costs a read an hour.
export const UNFINISHED_AFTER_MS = 60 * 60_000;
// Past this the hourly purge drops the row anyway (purgeOldJobTimings).
const UNFINISHED_WINDOW_MS = 7 * 24 * 60 * 60_000;
// Jobs asked about per sweep, newest first, and how many at once.
export const MAX_UNFINISHED = 100;
const UNFINISHED_BATCH = 10;

type Outcome = "settled" | "still_open" | "gone" | "failed";

/** Asks GitHub about jobs left open too long and saves what it says. */
export async function settleUnfinishedJobs(env: Env, now = Date.now()) {
  const db = createDb(env.DB);
  const timing = schema.jobTiming;
  const open = await db
    .select({
      id: timing.id,
      installationId: timing.installationId,
      repositoryId: timing.repositoryId,
      repo: timing.repositoryFullName,
    })
    .from(timing)
    .innerJoin(schema.githubInstallation, eq(schema.githubInstallation.id, timing.installationId))
    .where(
      and(
        isNull(timing.completedAt),
        isNull(schema.githubInstallation.suspendedAt),
        lt(timing.createdAt, new Date(now - UNFINISHED_AFTER_MS)),
        gt(timing.createdAt, new Date(now - UNFINISHED_WINDOW_MS)),
        // Asked within the hour already: GitHub still had it going.
        lt(timing.updatedAt, new Date(now - UNFINISHED_AFTER_MS)),
      ),
    )
    .orderBy(desc(timing.createdAt))
    .limit(MAX_UNFINISHED);

  const tokens = new Map<number, Promise<string>>();
  const tokenFor = (installationId: number) => {
    let token = tokens.get(installationId);
    if (!token) tokens.set(installationId, (token = appInstallationToken(env, installationId)));
    return token;
  };

  const settleOne = async (job: (typeof open)[number]): Promise<Outcome> => {
    try {
      const payload = await workflowJobPayload(
        await tokenFor(job.installationId),
        job.repo,
        job.id,
      );
      if (!payload) {
        // The run was deleted: nothing will ever finish it.
        await db.delete(timing).where(and(eq(timing.id, job.id), isNull(timing.completedAt)));
        await copyToHistory({ jobTiming: [job.id] });
        return "gone";
      }
      return (await saveJob(db, job, payload, now)) ? "settled" : "still_open";
    } catch (error) {
      log.warn("sweep.unfinished_job_failed", "unfinished job check failed", {
        jobId: job.id,
        repo: job.repo,
        error,
      });
      return "failed";
    }
  };

  const outcomes: Outcome[] = [];
  for (let i = 0; i < open.length; i += UNFINISHED_BATCH)
    outcomes.push(...(await Promise.all(open.slice(i, i + UNFINISHED_BATCH).map(settleOne))));
  const count = (kind: Outcome) => outcomes.filter((outcome) => outcome === kind).length;
  log.info("sweep.unfinished_jobs", "unfinished jobs", {
    checked: outcomes.length,
    settled: count("settled"),
    stillOpen: count("still_open"),
    gone: count("gone"),
    failed: count("failed"),
  });
}

/**
 * Saves GitHub's answer for one job through the same writes its webhook makes. Returns whether the
 * job has ended. One still going is marked as checked (started, if it has), so the next sweeps
 * skip it for an hour.
 */
async function saveJob(
  db: Db,
  job: { id: number; installationId: number; repositoryId: number; repo: string },
  payload: Record<string, unknown>,
  now: number,
) {
  const status = typeof payload.status === "string" ? payload.status : null;
  const finished = status === "completed";
  const message =
    finished || status === "in_progress"
      ? (toWebhookMessage("workflow_job", `settle-${job.id}`, {
          // The webhook GitHub would have sent.
          action: status,
          installation: { id: job.installationId },
          repository: { id: job.repositoryId, full_name: job.repo },
          workflow_job: payload,
        }) as WorkflowJobMessage | null)
      : null;
  if (message) {
    const installation = await findInstallation(db, job.installationId);
    await recordJobTiming(db, message, { installation, workspaceId: null });
    // A routed run's row too, so a lost webhook doesn't leave it going there either.
    await recordJobStateFromGitHub(db, job.id, {
      status: message.job.status,
      conclusion: message.job.conclusion,
      runnerName: message.job.runnerName,
      startedAt: message.job.startedAt ?? null,
      completedAt: message.job.completedAt ?? null,
    });
  } else if (finished) {
    // A job skipped outside a relay, which no report keeps (as recordJobTiming does).
    await db
      .delete(schema.jobTiming)
      .where(and(eq(schema.jobTiming.id, job.id), isNull(schema.jobTiming.completedAt)));
  }
  if (!finished)
    await db
      .update(schema.jobTiming)
      .set({ updatedAt: new Date(now) })
      .where(eq(schema.jobTiming.id, job.id));
  await copyToHistory({ jobTiming: [job.id] });
  return finished;
}
