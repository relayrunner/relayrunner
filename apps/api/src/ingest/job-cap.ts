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
import type { Db } from "../db/index.ts";
import { workspaceIdForInstallation } from "../github/installations.ts";
import { Recent } from "../recent.ts";
import { usageLimits } from "../routing/usage-limits.ts";
import { finishedJobs } from "./job-counts.ts";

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
    const workspaceId = await workspaceIdForInstallation(db, installationId);
    if (!workspaceId) return false;
    const { jobsPerMonth } = await usageLimits(db, workspaceId);
    if (jobsPerMonth === null) return false;
    return (await finishedJobs(db, installationId, monthStart(now))) >= jobsPerMonth;
  });
}

/** Forgets what pastJobCap read, for tests. */
export function forgetJobCaps() {
  checked.clear();
}
