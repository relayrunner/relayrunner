/**
 * Tells operators when one workspace sends an outsized share of every job: OUTSIZED_SHARE or more of
 * the last 24 hours' finished jobs, and at least OUTSIZED_MIN_JOBS of them, so a quiet day doesn't
 * flag a small workspace. The 15-minute cron checks; each workspace is pinged at most once per UTC
 * day (the ping's key, operator-pings.ts). Our own workspaces and test accounts are left out.
 */
import { and, count, gte, inArray, sql } from "drizzle-orm";
import { type Db, schema } from "../db/index.ts";
import type { Env } from "../env.ts";
import { HOUR_MS } from "../time.ts";
import { loadExclusions, parseGithubIds } from "./operator-pings.ts";
import { enqueueOperatorPing } from "./ping-queue.ts";
import { utcDay } from "../routing/usage-limits.ts";

export const OUTSIZED_SHARE = 0.25;
export const OUTSIZED_MIN_JOBS = 5_000;

/** The workspaces past the share in the 24 hours before `at`, with their jobs and relays. */
export async function outsizedWorkspaces(db: Db, at: Date, ignoredGithubIds: number[] = []) {
  const since = new Date(at.getTime() - 24 * HOUR_MS);
  const jobs = schema.jobCount;
  const rows = await db
    .select({
      installationId: jobs.installationId,
      jobs: sql<number>`sum(${jobs.success} + ${jobs.failed} + ${jobs.cancelled})`,
    })
    .from(jobs)
    .where(gte(jobs.hour, since))
    .groupBy(jobs.installationId);
  const total = rows.reduce((sum, row) => sum + Number(row.jobs), 0);
  const heavy = rows.filter(
    (row) => Number(row.jobs) >= OUTSIZED_MIN_JOBS && Number(row.jobs) >= total * OUTSIZED_SHARE,
  );
  if (!heavy.length) return [];
  const [workspaces, { ours }] = await Promise.all([
    db
      .select({ id: schema.workspace.id, installationId: schema.workspace.installationId })
      .from(schema.workspace)
      .where(
        inArray(
          schema.workspace.installationId,
          heavy.map((row) => row.installationId),
        ),
      ),
    loadExclusions(db, ignoredGithubIds),
  ]);
  const theirs = workspaces.filter((workspace) => !ours.has(workspace.id));
  if (!theirs.length) return [];
  const decisions = schema.routeDecision;
  const relays = new Map(
    (
      await db
        .select({ workspaceId: decisions.workspaceId, relays: count() })
        .from(decisions)
        .where(
          and(
            inArray(
              decisions.workspaceId,
              theirs.map((workspace) => workspace.id),
            ),
            gte(decisions.createdAt, since),
          ),
        )
        .groupBy(decisions.workspaceId)
    ).map((row) => [row.workspaceId, row.relays]),
  );
  const byInstallation = new Map(heavy.map((row) => [row.installationId, Number(row.jobs)]));
  return theirs.map((workspace) => ({
    workspaceId: workspace.id,
    jobs: byInstallation.get(workspace.installationId) ?? 0,
    total,
    relays: relays.get(workspace.id) ?? 0,
  }));
}

/** The 15-minute cron's entry: queues a ping for each outsized workspace. */
export async function pingOutsizedWorkspaces(env: Env, db: Db, at = new Date()) {
  const found = await outsizedWorkspaces(
    db,
    at,
    parseGithubIds(env.OPERATOR_PINGS_IGNORE_GITHUB_IDS),
  );
  const day = utcDay(at.getTime());
  await Promise.all(
    found.map((workspace) => enqueueOperatorPing({ kind: "outsized", day, ...workspace })),
  );
  return found.length;
}
