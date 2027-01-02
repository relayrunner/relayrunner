// One workspace for operators (Admin › Workspaces › a workspace): its routers, its members, the
// machines that take its jobs, routed and unrouted jobs over time, and its installation's GitHub API rate limit.
//
// Database cost: every statement reads one workspace through an index. Members by
// workspace_member_workspace_user_unique, routers by their tables' primary keys, machines by machine_workspace's primary key and
// machine.workspace_id, their jobs by job_timing_machine_idx over 7 days, and the chart from
// route_decision_hour with raw decisions for partial or unbuilt hours. The rate limit is one call to
// GitHub's /rate_limit, which doesn't count against the limit, with the token the workspace's
// Router already holds.
import { and, eq, gte, inArray, isNull, sql } from "drizzle-orm";
import { z } from "zod";
import type { Env } from "../env.ts";
import { type Db, schema } from "../db/index.ts";
import { rateLimits } from "../github/github-app.ts";
import { workspaceInstallationToken } from "../github/workspace-token.ts";
import { inWorkspace } from "../machines/machines.ts";
import { bucketStarts, Epoch } from "../reports/report-window.ts";
import { readDecisionSteps } from "../reports/route-decision-read.ts";
import { workspaceRouters } from "../routing/runner-orders.ts";
import { DAY_MS, HOUR_MS } from "../time.ts";

/** The chart's ranges, each with its window and bar length. */
export const WORKSPACE_RANGES = {
  "24h": { ms: DAY_MS, bucketMs: HOUR_MS },
  "7d": { ms: 7 * DAY_MS, bucketMs: 3 * HOUR_MS },
  "30d": { ms: 30 * DAY_MS, bucketMs: DAY_MS },
} as const;
export type WorkspaceRange = keyof typeof WORKSPACE_RANGES;

export const JobsQuery = z.object({
  range: z
    .enum(Object.keys(WORKSPACE_RANGES) as [WorkspaceRange, ...WorkspaceRange[]])
    .default("7d"),
  // The reader's start of an hour or day at or before the window's start, so bars line up with
  // their clock. Ignored when it doesn't.
  origin: Epoch.optional(),
});

const MACHINE_JOBS_MS = 7 * DAY_MS;

/** The workspace, its members, machines and routers, or null when there's no such workspace. */
export async function workspaceDetail(env: Env, db: Db, id: string, now = Date.now()) {
  const [workspace] = await db
    .select({
      id: schema.workspace.id,
      name: schema.workspace.name,
      logo: schema.workspace.logo,
      createdAt: schema.workspace.createdAt,
      installationId: schema.workspace.installationId,
      githubAccount: schema.githubInstallation.accountLogin,
    })
    .from(schema.workspace)
    .leftJoin(
      schema.githubInstallation,
      eq(schema.githubInstallation.id, schema.workspace.installationId),
    )
    .where(eq(schema.workspace.id, id))
    .limit(1);
  if (!workspace) return null;

  const [members, machines, routing] = await Promise.all([
    db
      .select({
        userId: schema.user.id,
        name: schema.user.name,
        email: schema.user.email,
        image: schema.user.image,
        role: schema.workspaceMember.role,
      })
      .from(schema.workspaceMember)
      .innerJoin(schema.user, eq(schema.user.id, schema.workspaceMember.userId))
      .where(eq(schema.workspaceMember.workspaceId, id))
      .orderBy(schema.workspaceMember.createdAt),
    db
      .select({
        id: schema.machine.id,
        name: schema.machine.name,
        source: schema.machine.source,
        owner: schema.user.name,
        os: schema.machine.os,
        arch: schema.machine.arch,
        cpus: schema.machine.cpuCores,
        lastSeenAt: schema.machine.lastSeenAt,
        pausedAt: schema.machine.pausedAt,
        sharing: schema.machine.sharing,
      })
      .from(schema.machine)
      .leftJoin(schema.user, eq(schema.user.id, schema.machine.userId))
      .where(and(inWorkspace(db, id), isNull(schema.machine.revokedAt)))
      .orderBy(schema.machine.name),
    workspaceRouters(db, id),
  ]);

  const ids = machines.map((m) => m.id);
  const [jobs, statuses] = await Promise.all([
    ids.length && workspace.installationId
      ? db
          .select({
            machineId: schema.jobTiming.machineId,
            jobs: sql<number>`count(*)`,
          })
          .from(schema.jobTiming)
          .where(
            and(
              inArray(schema.jobTiming.machineId, ids),
              gte(schema.jobTiming.completedAt, new Date(now - MACHINE_JOBS_MS)),
              eq(schema.jobTiming.installationId, workspace.installationId),
            ),
          )
          .groupBy(schema.jobTiming.machineId)
      : [],
    // Live status from each connected machine's MachineLink. A runner added from GitHub has none
    // here: it shows when it was last seen.
    Promise.all(
      machines.map((m) =>
        m.source === "github"
          ? null
          : env.MACHINE_LINK.getByName(m.id)
              .status()
              .catch(() => null),
      ),
    ),
  ]);
  const jobsOf = new Map(jobs.map((row) => [row.machineId, Number(row.jobs)]));

  return {
    id: workspace.id,
    name: workspace.name,
    logo: workspace.logo,
    githubAccount: workspace.githubAccount,
    createdAt: workspace.createdAt.toISOString(),
    members,
    routers: routing.routers.map(({ name, order }) => ({
      name,
      isDefault: name === routing.defaultRouter,
      // Every router but the first exists because someone saved it.
      saved: name !== routing.firstRouter || routing.firstSaved,
      repositories: routing.ownOrders
        .filter((own) => own.router === name)
        .map((own) => own.repository),
      steps: order.steps,
    })),
    machines: machines.map((m, i) => ({
      id: m.id,
      name: m.name,
      source: m.source,
      owner: m.owner,
      os: m.os,
      arch: m.arch,
      cpus: m.cpus,
      online: statuses[i]?.online ?? null,
      lastSeenAt: m.lastSeenAt?.toISOString() ?? null,
      paused: m.pausedAt !== null,
      sharing: m.sharing,
      jobs7d: jobsOf.get(m.id) ?? 0,
    })),
  };
}

/**
 * Routed and unrouted relay jobs in `range`, a bar each `bucketMs`, with the routed ones split by
 * the provider that took them (a runner order key: 'machine', 'github', 'blacksmith' and so on).
 */
export async function workspaceJobs(
  db: Db,
  id: string,
  { range, origin }: z.infer<typeof JobsQuery>,
  now = Date.now(),
) {
  const { ms, bucketMs } = WORKSPACE_RANGES[range];
  const window = { from: now - ms, to: now };
  const fits = origin !== undefined && origin <= window.from && origin > window.from - bucketMs;
  const buckets = {
    bucketMs,
    origin: fits ? origin : Math.floor(window.from / bucketMs) * bucketMs,
  };
  const rows = await readDecisionSteps(db, window, buckets, id);

  const bars = bucketStarts(window, buckets).map((start) => ({
    start,
    routed: 0,
    notRouted: 0,
    providers: {} as Record<string, number>,
  }));
  const totals = { routed: 0, notRouted: 0 };
  const byProvider = new Map<string, number>();
  // Saved and live counts can share a bar and step.
  for (const row of rows) {
    const jobs = Number(row.jobs);
    const bar = bars[Math.min(bars.length - 1, Math.max(0, Number(row.bucket)))]!;
    if (row.step === null) {
      bar.notRouted += jobs;
      totals.notRouted += jobs;
      continue;
    }
    bar.routed += jobs;
    bar.providers[row.step] = (bar.providers[row.step] ?? 0) + jobs;
    totals.routed += jobs;
    byProvider.set(row.step, (byProvider.get(row.step) ?? 0) + jobs);
  }
  return {
    range,
    bucketMs,
    buckets: bars,
    totals,
    // The providers that took jobs in the range, most jobs first.
    providers: [...byProvider]
      .map(([provider, jobs]) => ({ provider, jobs }))
      .sort((a, b) => b.jobs - a.jobs || a.provider.localeCompare(b.provider)),
  };
}

/** The installation's GitHub API rate limits, read with the workspace's shared token. */
export async function workspaceRateLimit(env: Env, workspaceId: string, installationId: number) {
  return rateLimits(await workspaceInstallationToken(env, workspaceId, installationId));
}
