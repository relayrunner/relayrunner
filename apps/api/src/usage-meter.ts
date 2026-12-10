// What a workspace used this UTC month, for its plan's limits and later its bill:
//
// - relays: counted by the workspace's Router as it answers them (src/routing/usage-limits.ts), so
//   reading them costs no D1 query and counting them costs no D1 write.
// - routed jobs: picks the Router sent to a runner (route_decision with a runner).
// - stored jobs: finished jobs, all of them, routed or not (job_count), which is what ingest costs.
//
// The live numbers come from usageMeter. The hourly signals task also saves the month's totals in
// workspace_usage_month once a day (recordUsageMonth), and on the 1st the month before's final
// totals, so they outlast route_decision's 90 days.
import { and, eq, gte, isNotNull, lt, sql } from "drizzle-orm";
import type { UsageMeter } from "@relayrunner/api-types";
import { isMissingTable, schema, type Db } from "./db/index.ts";
import type { Env } from "./env.ts";
import type { UsageCount } from "./routing/usage-limits.ts";
import { utcDayKey, utcMonthKey } from "./time.ts";

/** The UTC month's first and the next month's first, for "YYYY-MM". */
function monthBounds(month: string) {
  const [year, index] = month.split("-").map(Number) as [number, number];
  return { from: new Date(Date.UTC(year, index - 1, 1)), to: new Date(Date.UTC(year, index, 1)) };
}

/** The relays the Router counted in `month`: this month's, or the month before's once it moved on. */
function monthRelays(count: UsageCount | null, month: string) {
  if (count?.month === month) return count.monthCount ?? 0;
  if (count?.lastMonth?.month === month) return count.lastMonth.count;
  return 0;
}

async function monthJobs(db: Db, workspace: MeteredWorkspace, month: string) {
  const { from, to } = monthBounds(month);
  const decision = schema.routeDecision;
  const jobs = schema.jobCount;
  const [[routed], [stored]] = await Promise.all([
    db
      .select({ jobs: sql<number>`count(*)` })
      .from(decision)
      .where(
        and(
          eq(decision.workspaceId, workspace.id),
          gte(decision.createdAt, from),
          lt(decision.createdAt, to),
          isNotNull(decision.runner),
        ),
      ),
    db
      .select({
        jobs: sql<number>`coalesce(sum(${jobs.success} + ${jobs.failed} + ${jobs.cancelled}), 0)`,
      })
      .from(jobs)
      .where(
        and(
          eq(jobs.installationId, workspace.installationId),
          gte(jobs.hour, from),
          lt(jobs.hour, to),
        ),
      ),
  ]);
  return { routedJobs: Number(routed?.jobs ?? 0), storedJobs: Number(stored?.jobs ?? 0) };
}

interface MeteredWorkspace {
  id: string;
  installationId: number;
}

/** The workspace's usage so far this UTC month. */
export async function usageMeter(
  env: Env,
  db: Db,
  workspace: MeteredWorkspace,
  now = Date.now(),
): Promise<UsageMeter> {
  const month = utcMonthKey(now);
  const [count, jobs] = await Promise.all([
    env.ROUTER.getByName(workspace.id).usage(),
    monthJobs(db, workspace, month),
  ]);
  return {
    month,
    relays: monthRelays(count, month),
    relaysToday: count?.day === utcDayKey(now) ? count.dayCount : 0,
    ...jobs,
  };
}

/**
 * Saves the month's totals so far, and on the 1st the month before's final ones. Run once a day
 * per installation. A month with no usage gets no row.
 */
export async function recordUsageMonth(env: Env, db: Db, installationId: number, now = Date.now()) {
  const [workspace] = await db
    .select({ id: schema.workspace.id, installationId: schema.workspace.installationId })
    .from(schema.workspace)
    .where(eq(schema.workspace.installationId, installationId))
    .limit(1);
  if (!workspace) return;
  const month = utcMonthKey(now);
  const months =
    new Date(now).getUTCDate() === 1 ? [utcMonthKey(now - 86_400_000), month] : [month];
  const count = await env.ROUTER.getByName(workspace.id).usage();
  const rows = await Promise.all(
    months.map(async (key) => ({
      workspaceId: workspace.id,
      month: key,
      relays: monthRelays(count, key),
      ...(await monthJobs(db, workspace, key)),
      updatedAt: new Date(now),
    })),
  );
  const table = schema.workspaceUsageMonth;
  const used = rows.filter((row) => row.relays || row.routedJobs || row.storedJobs);
  if (used.length === 0) return;
  try {
    await db
      .insert(table)
      .values(used)
      .onConflictDoUpdate({
        target: [table.workspaceId, table.month],
        set: {
          relays: sql`excluded.relays`,
          routedJobs: sql`excluded.routed_jobs`,
          storedJobs: sql`excluded.stored_jobs`,
          updatedAt: sql`excluded.updated_at`,
        },
      });
  } catch (error) {
    if (!isMissingTable(error)) throw error;
  }
}

/** Whether this hour is the installation's hour of the day to save its month (spread over the day). */
export const usageMonthHour = (installationId: number, now = Date.now()) =>
  new Date(now).getUTCHours() === (installationId + 12) % 24;
