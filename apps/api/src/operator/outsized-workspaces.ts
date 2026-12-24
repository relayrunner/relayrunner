/**
 * Tells operators when one workspace routes an outsized share of every routed job: OUTSIZED_SHARE
 * or more of the last 24 hours' route decisions, and at least OUTSIZED_MIN_ROUTED of them, so a
 * quiet day doesn't flag a small workspace. Jobs GitHub only tells us about (the workspace's other
 * CI, on runners it picked itself) don't count: they cost a webhook and an hourly counter, and the
 * ping shows them only for scale. The 15-minute cron checks once an hour; each workspace is pinged
 * at most once per UTC day (the ping's key, operator-pings.ts). Our own workspaces and test
 * accounts are left out.
 */
import { and, gte, inArray, sql } from "drizzle-orm";
import { type Db, schema } from "../db/index.ts";
import type { Env } from "../env.ts";
import { readDecisions } from "../reports/route-decision-read.ts";
import { DAY_MS, utcDayKey } from "../time.ts";
import { loadExclusions } from "./operator-pings.ts";
import { parseGithubIds } from "./test-accounts.ts";
import { enqueueOperatorPing } from "./ping-queue.ts";

export const OUTSIZED_SHARE = 0.25;
export const OUTSIZED_MIN_ROUTED = 2_000;

/** The workspaces past the share in the 24 hours before `at`, with their routed and seen jobs. */
export async function outsizedWorkspaces(db: Db, at: Date, ignoredGithubIds: number[] = []) {
  const since = new Date(at.getTime() - DAY_MS);
  const day = { from: since.getTime(), to: at.getTime() };
  const [rows, { ours }] = await Promise.all([
    readDecisions(db, day, { origin: day.from, bucketMs: DAY_MS }),
    loadExclusions(db, ignoredGithubIds),
  ]);
  const byWorkspace = new Map<string, number>();
  for (const { workspaceId, jobs } of rows)
    byWorkspace.set(workspaceId, (byWorkspace.get(workspaceId) ?? 0) + jobs);
  const totalRouted = rows.reduce((sum, row) => sum + row.jobs, 0);
  const heavy = new Map(
    [...byWorkspace].filter(
      ([id, routed]) =>
        !ours.has(id) && routed >= OUTSIZED_MIN_ROUTED && routed >= totalRouted * OUTSIZED_SHARE,
    ),
  );
  if (!heavy.size) return [];
  const workspaces = await db
    .select({ id: schema.workspace.id, installationId: schema.workspace.installationId })
    .from(schema.workspace)
    .where(inArray(schema.workspace.id, [...heavy.keys()]));
  const jobs = schema.jobCount;
  const seenRows = await db
    .select({
      installationId: jobs.installationId,
      jobs: sql<number>`sum(${jobs.success} + ${jobs.failed} + ${jobs.cancelled})`,
    })
    .from(jobs)
    .where(
      and(
        inArray(
          jobs.installationId,
          workspaces.map((workspace) => workspace.installationId),
        ),
        gte(jobs.hour, since),
      ),
    )
    .groupBy(jobs.installationId);
  const seen = new Map(seenRows.map((row) => [row.installationId, Number(row.jobs)]));
  return workspaces.map((workspace) => ({
    workspaceId: workspace.id,
    routed: heavy.get(workspace.id) ?? 0,
    totalRouted,
    jobs: seen.get(workspace.installationId) ?? 0,
  }));
}

/**
 * The 15-minute cron's entry: once an hour (the job counts are hourly), queues a ping for each
 * outsized workspace.
 */
export async function pingOutsizedWorkspaces(env: Env, db: Db, at = new Date()) {
  if (at.getUTCMinutes() >= 15) return 0;
  const found = await outsizedWorkspaces(
    db,
    at,
    parseGithubIds(env.OPERATOR_PINGS_IGNORE_GITHUB_IDS),
  );
  const day = utcDayKey(at.getTime());
  await Promise.all(
    found.map((workspace) => enqueueOperatorPing({ kind: "outsized", day, ...workspace })),
  );
  return found.length;
}
