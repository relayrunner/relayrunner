// Whether a routed job that waited out SLOW_START_MS on a hosted provider is only in line there.
// Providers don't say how full they are, so this goes by the account's other jobs: a provider that's
// still starting or running them is working, not stuck.

import { type HostedProviderId, hostedProviderOf } from "@relayrunner/providers";
import { and, eq, gte, inArray, isNotNull, isNull, or } from "drizzle-orm";
import { type Db, schema } from "../db/index.ts";
import { isTakeoverRunner } from "./labels.ts";
import { sharesLimits } from "./provider-backlog.ts";
import { SLOW_START_MS } from "./provider-takeover.ts";
import { OCCUPYING_STATUSES } from "./running-limits.ts";

// How far back unfinished jobs are read. One that waits or runs longer isn't seen.
const OLDEST_MS = 6 * 60 * 60_000;

/** A job of the account, by its runner label. */
export interface LineJob {
  repositoryId: number;
  runId: number;
  label: string;
  // "started": a runner took it within SLOW_START_MS, and it may have finished since.
  // "running": a runner took it before that, and it's still going.
  state: "waiting" | "started" | "running";
}

/**
 * The installation's jobs that say how a provider's line moves. Until they finish, only jobs in
 * runs with a relay are stored, or on a provider with a `maxRunning` (src/ingest/live-rows.ts), so
 * another workflow's waiting jobs may be missing.
 */
export async function lineJobs(db: Db, installationId: number, now: number): Promise<LineJob[]> {
  const t = schema.jobTiming;
  const j = schema.workflowJob;
  const recent = new Date(now - SLOW_START_MS);
  const columns = {
    repositoryId: t.repositoryId,
    runId: t.runId,
    labels: t.labels,
    runner: t.runnerName,
    startedAt: t.startedAt,
  };
  const [open, finished] = await Promise.all([
    db
      .select(columns)
      .from(t)
      .leftJoin(j, eq(j.id, t.id))
      .where(
        and(
          eq(t.installationId, installationId),
          isNull(t.completedAt),
          gte(t.createdAt, new Date(now - OLDEST_MS)),
          // One held back by an approval or a concurrency group isn't in line.
          or(isNull(j.status), inArray(j.status, OCCUPYING_STATUSES)),
        ),
      ),
    // A job that started since `recent` can only have finished since then too.
    db
      .select(columns)
      .from(t)
      .where(
        and(
          eq(t.installationId, installationId),
          gte(t.completedAt, recent),
          gte(t.startedAt, recent),
          // One cancelled while it waited never had a runner.
          isNotNull(t.runnerName),
        ),
      ),
  ]);
  return [...open, ...finished].flatMap(({ repositoryId, runId, labels, runner, startedAt }) => {
    // A job a takeover ended says nothing about the provider.
    if (labels.length !== 1 || (runner && isTakeoverRunner(runner))) return [];
    const state = !runner ? "waiting" : startedAt && startedAt >= recent ? "started" : "running";
    return [{ repositoryId, runId, label: labels[0]!, state }];
  });
}

/** Whether one of the provider's runners took a job of the repo, so it can see the repo. */
export const tookRepoJob = (jobs: LineJob[], key: HostedProviderId, repositoryId: number) =>
  jobs.some(
    (job) =>
      job.repositoryId === repositoryId &&
      job.state !== "waiting" &&
      hostedProviderOf(job.label) === key,
  );

/**
 * Whether the job stays in line instead of being ended. One whose relay will be re-run (`rerun`)
 * stays only while the provider starts jobs and another run's job waits on the same label, which
 * GitHub could hand our runner instead; re-running the relay re-runs its own run's jobs too. Any
 * other would only fail, so a job still running there is enough.
 */
export function leaveInLine(
  jobs: LineJob[],
  key: HostedProviderId,
  job: { runId: number; label: string },
  rerun: boolean,
): boolean {
  const there = jobs.filter(({ label }) => sharesLimits(key, job.label, label));
  const starting = there.some(({ state }) => state === "started");
  if (!rerun) return starting || there.some(({ state }) => state === "running");
  const label = job.label.toLowerCase();
  return (
    starting &&
    there.some(
      (other) =>
        other.state === "waiting" &&
        other.runId !== job.runId &&
        other.label.toLowerCase() === label,
    )
  );
}
