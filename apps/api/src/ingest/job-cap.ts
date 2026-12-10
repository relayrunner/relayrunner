/**
 * A workspace's monthly job cap (UsageLimits.jobsPerMonth, src/routing/usage-limits.ts), off unless
 * an operator sets one. Past it, for the rest of the UTC month, the webhook queue keeps the
 * workspace's jobs and runs in a lighter form (live-rows.ts): only a finished job's timing and a
 * finished run are stored, so each costs one write instead of one per status change. Counts, spend and minutes stay
 * whole (they're taken from finished jobs), and routing is untouched. What's missing is live
 * status on the Runs page until each job or run finishes.
 *
 * Jobs this month come from job_count, the hourly per-installation counter. The answer is kept in
 * this isolate's memory for a few minutes, so a busy workspace's webhooks don't each read it.
 */
import { and, eq, gte, sql } from "drizzle-orm";
import { type Db, schema } from "../db/index.ts";
import { Recent } from "../recent.ts";
import { usageLimits } from "../routing/usage-limits.ts";

const CHECK_TTL_MS = 5 * 60_000;
const checked = new Recent<number, boolean>(10_000);

/** The UTC midnight starting the month `ms` falls in. */
export function monthStart(ms: number) {
  const day = new Date(ms);
  return new Date(Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), 1));
}

/** Whether the installation's workspace is past its monthly job cap. */
export function pastJobCap(db: Db, installationId: number, now = Date.now()): Promise<boolean> {
  return checked.get(installationId, CHECK_TTL_MS, async () => {
    const [workspace] = await db
      .select({ id: schema.workspace.id })
      .from(schema.workspace)
      .where(eq(schema.workspace.installationId, installationId))
      .limit(1);
    if (!workspace) return false;
    const { jobsPerMonth } = await usageLimits(db, workspace.id);
    if (jobsPerMonth === null) return false;
    const jobs = schema.jobCount;
    const [row] = await db
      .select({
        jobs: sql<number>`coalesce(sum(${jobs.success} + ${jobs.failed} + ${jobs.cancelled}), 0)`,
      })
      .from(jobs)
      .where(and(eq(jobs.installationId, installationId), gte(jobs.hour, monthStart(now))));
    return Number(row?.jobs ?? 0) >= jobsPerMonth;
  });
}

/** Forgets what pastJobCap read, for tests. */
export function forgetJobCaps() {
  checked.clear();
}
