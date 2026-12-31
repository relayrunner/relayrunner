// What's left to do once a relay has its answer: keep the decision, and watch the jobs it sent to a
// hosted provider (src/routing/provider-takeover.ts). GitHub queues those jobs as soon as the relay
// is answered, so a job's `queued` webhook can find no decision yet and leave it unwatched.
//
// Both sides write before they read. The webhook stores the job, then looks for the decision
// (watchProviderJob in src/ingest/webhook-queue.ts). This keeps the decision, then looks for stored
// jobs. So whichever comes second sees the other, and when both do, the job's one ProviderTakeover
// takes the first and ignores the second.
//
// PickRunner stores the handoff before it answers the relay and forgets it once this is done, so a
// database that's down or a deploy midway only delays it.

import { hostedProviderOf } from "@relayrunner/providers";
import { and, eq, gte } from "drizzle-orm";
import { createDb, type Db, schema } from "../db/index.ts";
import type { Env } from "../env.ts";
import { attemptJobs, workflowJobState } from "../github/actions-api.ts";
import { workspaceInstallationToken } from "../github/workspace-token.ts";
import { runHasPick } from "../ingest/jobs.ts";
import { takeoverName } from "./provider-takeover.ts";
import { type PickRecord, recordPicks } from "./route-decisions.ts";

// How long a handoff waits before each new try: this, doubling, up to the longest.
export const HANDOFF_RETRY_MS = 30_000;
const MAX_HANDOFF_RETRY_MS = 15 * 60_000;
// GitHub gives up on a queued job after a day, so there's nothing left to watch by then.
export const HANDOFF_WINDOW_MS = 24 * 60 * 60_000;

export interface Handoff {
  installationId: number;
  workspaceId: string;
  repositoryId: number;
  repo: string;
  runId: number;
  runAttempt: number;
  // The relay's name on GitHub, and its job id there when its message said.
  relay: string | null;
  relayJobId: number | null;
  // Whether the relay's own webhook was stored before the answer. Without it, the webhooks of the
  // run's other jobs don't store them, and only GitHub can list them.
  relayStored: boolean;
  picks: PickRecord[];
  // Just before the relay was answered (epoch ms). A job that needs the relay queues after it.
  answeredAt: number;
  // Whether GitHub took the answer. False when the pick runner was cut off, or the call failed,
  // before it could tell.
  answered: boolean;
  tries: number;
  retryAt: number;
}

/** The handoff of a relay about to be answered with a runner, or null when it kept no decision. */
export async function newHandoff(
  db: Db,
  picks: PickRecord[],
  relay: { name: string | null; jobId: number | null; own: boolean; installationId: number },
): Promise<Handoff | null> {
  const [first] = picks;
  if (!first || first.repositoryId === null) return null;
  const { repo, runId, runAttempt } = first.context;
  // The pick runner's own relay is stored: its webhook started the pick runner after storing it.
  const relayStored = relay.own || (await runHasPick(db, runId).catch(() => false));
  const now = Date.now();
  return {
    installationId: relay.installationId,
    workspaceId: first.workspaceId,
    repositoryId: first.repositoryId,
    repo,
    runId,
    runAttempt,
    relay: relay.name,
    relayJobId: relay.jobId,
    relayStored,
    picks,
    answeredAt: now,
    answered: false,
    tries: 0,
    retryAt: now + HANDOFF_RETRY_MS,
  };
}

/** The handoff after a try that didn't finish it, or null once it's too late for another. */
export function nextTry(handoff: Handoff, waitMs = 0): Handoff | null {
  const now = Date.now();
  if (now - handoff.answeredAt >= HANDOFF_WINDOW_MS) return null;
  const delay = Math.min(HANDOFF_RETRY_MS * 2 ** handoff.tries, MAX_HANDOFF_RETRY_MS);
  return { ...handoff, tries: handoff.tries + 1, retryAt: now + Math.max(delay, waitMs) };
}

/**
 * Keeps the relay's decisions and watches the jobs that queued before they were kept. Safe to run
 * again after any part of it failed. `unanswered`: GitHub never took the answer, so there's nothing
 * to keep. `waiting`: GitHub can't say yet.
 */
export async function handOff(
  env: Env,
  handoff: Handoff,
): Promise<{ result: "done" | "unanswered" | "waiting"; watched: number }> {
  if (!handoff.answered) {
    const answer = await answerOf(env, handoff);
    if (answer !== "answered") return { result: answer, watched: 0 };
  }
  const db = createDb(env.DB);
  await recordPicks(db, handoff.relay, handoff.picks);
  return { result: "done", watched: await watchQueuedJobs(env, db, handoff) };
}

const tokenOf = (env: Env, { workspaceId, installationId }: Handoff) =>
  workspaceInstallationToken(env, workspaceId, installationId);

async function answerOf(env: Env, handoff: Handoff) {
  // Without the relay's id there's no asking. A decision too many does less harm than a stuck job.
  if (handoff.relayJobId === null) return "answered";
  const relay = await workflowJobState(
    await tokenOf(env, handoff),
    handoff.repo,
    handoff.relayJobId,
  );
  if (relay && relay.status !== "completed") return "waiting";
  return relay?.conclusion === "success" ? "answered" : "unanswered";
}

interface QueuedJob {
  id: number;
  name: string;
  workflow: string | null;
  runAttempt: number;
  labels: string[];
  queuedAt: number;
}

// Starts a ProviderTakeover for each job still queued on a hosted label the relay answered.
async function watchQueuedJobs(env: Env, db: Db, handoff: Handoff) {
  const labels = new Set(
    handoff.picks.flatMap(({ decision }) =>
      decision?.runner && hostedProviderOf(decision.runner) ? [decision.runner] : [],
    ),
  );
  if (labels.size === 0) return 0;
  // A job that names the label itself may be in the run too, and usually queued with the relay. One
  // from before the answer can't need the relay. GitHub's times are in whole seconds.
  const since = Math.floor(handoff.answeredAt / 1000) * 1000;
  const queued = handoff.relayStored
    ? await storedJobs(db, handoff)
    : await listedJobs(env, handoff);
  const jobs = queued.filter(
    (job) => job.labels.length === 1 && labels.has(job.labels[0]!) && job.queuedAt >= since,
  );
  await Promise.all(
    jobs.map((job) =>
      env.PROVIDER_TAKEOVER.getByName(takeoverName(job.id)).start({
        jobId: job.id,
        jobName: job.name,
        workflow: job.workflow,
        installationId: handoff.installationId,
        workspaceId: handoff.workspaceId,
        repo: handoff.repo,
        repositoryId: handoff.repositoryId,
        runId: handoff.runId,
        runAttempt: job.runAttempt,
        key: hostedProviderOf(job.labels[0]!)!,
        label: job.labels[0]!,
        queuedAt: job.queuedAt,
      }),
    ),
  );
  return jobs.length;
}

// Later attempts count too: "Re-run failed jobs" reuses the relay's answer.
async function storedJobs(db: Db, handoff: Handoff): Promise<QueuedJob[]> {
  const table = schema.workflowJob;
  const rows = await db
    .select({
      id: table.id,
      name: table.name,
      workflow: table.workflowName,
      runAttempt: table.runAttempt,
      labels: table.labels,
      queuedAt: table.githubCreatedAt,
    })
    .from(table)
    .where(
      and(
        eq(table.runId, handoff.runId),
        eq(table.kind, "job"),
        eq(table.repositoryId, handoff.repositoryId),
        eq(table.status, "queued"),
        gte(table.runAttempt, handoff.runAttempt),
        // Told apart within the second: a job we heard of before the answer can't need the relay.
        gte(table.createdAt, new Date(handoff.answeredAt)),
      ),
    );
  return rows.map((row) => ({ ...row, queuedAt: row.queuedAt.getTime() }));
}

async function listedJobs(env: Env, handoff: Handoff): Promise<QueuedJob[]> {
  const { repo, runId, runAttempt } = handoff;
  const jobs = await attemptJobs(await tokenOf(env, handoff), repo, runId, runAttempt);
  return jobs
    .filter((job) => job.status === "queued")
    .map((job) => ({
      id: job.id,
      name: job.name,
      workflow: job.workflow_name ?? null,
      runAttempt: job.run_attempt,
      labels: job.labels,
      queuedAt: Date.parse(job.created_at ?? ""),
    }));
}
