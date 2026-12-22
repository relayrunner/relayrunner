// What a workspace used this UTC month, for its plan's limits and later its bill:
//
// - relays and routed jobs: counted by the workspace's Router as it answers relays
//   (src/routing/usage-limits.ts), so counting them costs no D1 write and reading them no D1 query.
//   A routed job is a pick the Router sent to a runner. Counted from the meter's first deploy.
// - stored jobs: finished jobs, routed or not (job_count), which is what ingest costs us and what
//   the monthly job cap counts.
//
// The hourly signals task also saves the totals in workspace_usage_month once a day
// (recordUsageMonth): the month so far, and the month before's final totals while the Router still
// holds them, so they last.
import { sql } from "drizzle-orm";
import { firstChargeAt, PLANS } from "@relayrunner/billing";
import type { PlanUsage, UsageMeter } from "@relayrunner/api-types";
import { isMissingTable, schema, type Db } from "./db/index.ts";
import { billingState } from "./stripe-customer.ts";
import type { Env } from "./env.ts";
import { workspaceIdForInstallation } from "./github/installations.ts";
import { finishedJobs } from "./ingest/job-counts.ts";
import { limitsSource, type UsageCount, upgradeFor } from "./routing/usage-limits.ts";
import { trialEndsAt } from "./workspace-plan.ts";
import { utcDayKey, utcMonthBounds, utcMonthKey } from "./time.ts";

/** The relays and routed jobs the Router counted in `month`: this month's, or the month before's. */
function routerCounts(count: UsageCount | null, month: string) {
  if (count?.month === month)
    return { relays: count.monthCount ?? 0, routedJobs: count.monthRouted ?? 0 };
  if (count?.lastMonth?.month === month)
    return { relays: count.lastMonth.count, routedJobs: count.lastMonth.routed };
  return { relays: 0, routedJobs: 0 };
}

function storedJobs(db: Db, installationId: number, month: string) {
  const { from, to } = utcMonthBounds(month);
  return finishedJobs(db, installationId, from, to);
}

/** The workspace's usage so far this UTC month. */
/** A workspace's plan, the limits its relays and jobs count against, and what it used this month. */
export async function planUsage(
  env: Env,
  db: Db,
  workspace: { id: string; installationId: number },
): Promise<PlanUsage> {
  const [source, meter, billing] = await Promise.all([
    limitsSource(db, workspace.id),
    usageMeter(env, db, workspace),
    billingState(db, workspace.id),
  ]);
  const { limits, own, plan } = source;
  // A subscription's own end is only a deadline for a late renewal: it ends once it's canceled.
  const endsAt = plan.subscribed ? billing.cancelsAt : plan.endsAt;
  // During a trial, the plan to stay on. A subscription keeps paying whatever an operator set since.
  const trialEnds = trialEndsAt(plan);
  const staysOn = trialEnds && !own ? PLANS[plan.plan] : null;
  const upgrade = billing.subscribed ? null : (upgradeFor(source) ?? staysOn);
  return {
    plan: plan.plan,
    name: PLANS[plan.plan].name,
    endsAt: endsAt?.toISOString() ?? null,
    trial: trialEnds !== null && !billing.subscribed,
    ownLimits: own,
    billingAccount: billing.account,
    limits: {
      relaysPerMinute: limits.minute,
      relaysPerDay: limits.day,
      relaysPerDaySoft: limits.daySoft ?? false,
      jobsPerMonth: limits.jobsPerMonth,
    },
    upgrade: upgrade && {
      ...upgrade,
      firstCharge: firstChargeAt(trialEnds)?.toISOString() ?? null,
    },
    meter,
  };
}

export async function usageMeter(
  env: Env,
  db: Db,
  workspace: { id: string; installationId: number },
  now = Date.now(),
): Promise<UsageMeter> {
  const month = utcMonthKey(now);
  const [count, stored] = await Promise.all([
    env.ROUTER.getByName(workspace.id).usage(),
    storedJobs(db, workspace.installationId, month),
  ]);
  return {
    month,
    ...routerCounts(count, month),
    relaysToday: count?.day === utcDayKey(now) ? count.dayCount : 0,
    storedJobs: stored,
  };
}

/**
 * Saves the month's totals so far, and the month before's final ones while the Router holds them.
 * Reads on `db` (a replica will do) and writes on `primary`. A month with no usage gets no row.
 */
export async function recordUsageMonth(
  env: Env,
  db: Db,
  primary: Db,
  installationId: number,
  now = Date.now(),
) {
  const workspaceId = await workspaceIdForInstallation(db, installationId);
  if (!workspaceId) return;
  const count = await env.ROUTER.getByName(workspaceId).usage();
  const months = [utcMonthKey(now), count?.lastMonth?.month].filter((month) => month !== undefined);
  const rows = await Promise.all(
    months.map(async (month) => ({
      workspaceId,
      month,
      ...routerCounts(count, month),
      storedJobs: await storedJobs(db, installationId, month),
      updatedAt: new Date(now),
    })),
  );
  const used = rows.filter((row) => row.relays || row.routedJobs || row.storedJobs);
  if (used.length === 0) return;
  const table = schema.workspaceUsageMonth;
  try {
    await primary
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
