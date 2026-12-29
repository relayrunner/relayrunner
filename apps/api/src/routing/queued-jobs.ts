// Jobs GitHub already has queued for a workspace's runners added from GitHub. Such a runner takes
// any job whose labels it carries, not only the ones RelayRunner routes to it, so a runner that
// just went idle is often about to take an older job queued on its plain labels (`runs-on:
// [self-hosted, check]`). Picking it then pins the routed job behind that one. The pick counts
// those jobs against the idle runners first (claimedByQueued), so it only picks a runner nothing
// queued on GitHub is about to take.

import { and, eq, gte, inArray, isNull, or } from "drizzle-orm";
import { type Db, schema } from "../db/index.ts";
import { type GroupAccess, matchLabels, routingLabelFromLabels } from "../github/github-runners.ts";
import { type Candidate, hasLabels } from "./routing.ts";
import { OCCUPYING_STATUSES } from "./running-limits.ts";

// GitHub gives up on a queued job after a day.
const QUEUED_FOR_MS = 24 * 60 * 60_000;

/** A job queued on GitHub that no runner has taken yet. */
export interface WaitingOnGitHub {
  repositoryId: number;
  labels: string[];
}

const waitingOnGitHub = (installationId: number, now: number) => {
  const t = schema.jobTiming;
  const j = schema.workflowJob;
  return and(
    eq(t.installationId, installationId),
    isNull(t.completedAt),
    isNull(t.startedAt),
    isNull(t.runnerName),
    gte(t.queuedAt, new Date(now - QUEUED_FOR_MS)),
    // One held back by an approval or a concurrency group isn't queued yet. Needs workflow_job joined.
    or(isNull(j.status), inArray(j.status, OCCUPYING_STATUSES)),
  );
};

/**
 * The installation's jobs GitHub has queued and no runner has started, oldest first, from their
 * webhooks (job_timing). Jobs on a RelayRunner routing or pool label are left out: the Router's
 * own routes already hold their runners.
 */
export async function queuedJobs(db: Db, installationId: number, now: number) {
  const t = schema.jobTiming;
  const rows = await db
    .select({ repositoryId: t.repositoryId, labels: t.labels })
    .from(t)
    .leftJoin(schema.workflowJob, eq(schema.workflowJob.id, t.id))
    .where(waitingOnGitHub(installationId, now))
    .orderBy(t.queuedAt);
  return rows.filter((row) => matchLabels(row.labels).length === row.labels.length);
}

/** Whether GitHub has a job other than `jobId` queued on an added runner's own label. */
export async function othersQueuedOn(
  db: Db,
  installationId: number,
  label: string,
  jobId: number,
  now: number,
) {
  const rows = await db
    .select({ id: schema.jobTiming.id, labels: schema.jobTiming.labels })
    .from(schema.jobTiming)
    .leftJoin(schema.workflowJob, eq(schema.workflowJob.id, schema.jobTiming.id))
    .where(waitingOnGitHub(installationId, now));
  return rows.some((row) => row.id !== jobId && routingLabelFromLabels(row.labels) === label);
}

/** An idle runner added from GitHub, with what it may take. */
export interface IdleAdded {
  machine: Candidate;
  // Its repo for a repo runner, or null for an org runner.
  repositoryId: number | null;
  // Its runner group's access, for an org runner (null when unknown: then any repo).
  access?: GroupAccess | null;
}

// Whether a runner's group lets a repo's jobs use it. The repo's visibility isn't known here, so
// only a `selected` group's list rules a repo out.
function mayTake(runner: IdleAdded, repositoryId: number) {
  if (runner.repositoryId !== null) return runner.repositoryId === repositoryId;
  const access = runner.access;
  if (!access) return true;
  if (access.restrictedToWorkflows) return false;
  return access.visibility !== "selected" || (access.repositoryIds ?? []).includes(repositoryId);
}

/**
 * The idle runners GitHub is about to give to jobs already queued for them: each queued job, oldest
 * first, takes one idle runner with all its labels. Of those, a runner the routed job can't use
 * goes first (`wanted` says which it can), so the pick keeps every runner it could still have.
 */
export function claimedByQueued(
  idle: IdleAdded[],
  queued: WaitingOnGitHub[],
  wanted: (machine: Candidate) => boolean,
): Set<string> {
  const claimed = new Set<string>();
  for (const job of queued) {
    const takers = idle.filter(
      (runner) =>
        !claimed.has(runner.machine.id) &&
        hasLabels(runner.machine.labels, job.labels) &&
        mayTake(runner, job.repositoryId),
    );
    if (takers.length === 0) continue;
    const taker = takers.find((runner) => !wanted(runner.machine)) ?? takers[0];
    claimed.add(taker.machine.id);
    if (claimed.size === idle.length) break;
  }
  return claimed;
}
