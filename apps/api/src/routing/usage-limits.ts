// Fair-use limits on how many relays a workspace routes: per minute and per UTC day. Past either,
// the Router still answers every relay, but only a GitHub-hosted step the workspace's own order
// has (and hasn't turned off) takes the job, and each other step says why in the run's route walk
// (the `usage_limit` skip). An order without one can't route the job until the window resets: we
// never add GitHub-hosted, since a workspace may leave it out to avoid paying for its minutes. The
// limits come from the workspace's plan (@relayrunner/billing, src/workspace-plan.ts), and free's
// sit well above what workspaces route today. An operator can set a workspace's own limits, or none,
// with the set_usage_limits action (operator/ops-actions.ts); those replace its plan's.
//
// A workspace can also have a monthly job cap, off by default: past it, its jobs are kept in a
// lighter form (src/ingest/job-cap.ts).
//
// The paid plan's daily limit is soft: relays past it keep routing, and only operators hear about it.
//
// The Router counts relays in its own storage (one Router per workspace), so a relay costs no D1
// write. The first relay past a limit in a UTC day opens a workspace health issue, which emails the
// workspace's owners and admins (src/alerts/usage-issues.ts), and pings operators.
import type { UsageOver, UsageWindow } from "@relayrunner/activity";
import { type PlanId, PLANS } from "@relayrunner/billing";
import { eq } from "drizzle-orm";
import { isMissingTable, schema, type Db } from "../db/index.ts";
import { utcDayKey } from "../time.ts";
import { activePlan, workspacePlan, type WorkspacePlan } from "../workspace-plan.ts";
import type { WalkOrder } from "./routing.ts";

/**
 * Relays per minute and per UTC day, and jobs kept in full per UTC month (src/ingest/job-cap.ts).
 * Null is no limit. Relays past a soft daily limit keep routing.
 */
export type UsageLimits = Record<UsageWindow, number | null> & {
  jobsPerMonth: number | null;
  daySoft?: true;
};

/** A plan's limits, as the Router counts them. */
export function planUsageLimits(plan: PlanId): UsageLimits {
  const limits = PLANS[plan].limits;
  return {
    minute: limits.relaysPerMinute,
    day: limits.relaysPerDay,
    jobsPerMonth: limits.jobsPerMonth,
    ...(limits.relaysPerDaySoft && { daySoft: true as const }),
  };
}

const table = schema.workspaceUsageLimit;

const ownOf = (row: {
  relaysPerMinute: number | null;
  relaysPerDay: number | null;
  jobsPerMonth: number | null;
}): UsageLimits => ({
  minute: row.relaysPerMinute,
  day: row.relaysPerDay,
  jobsPerMonth: row.jobsPerMonth,
});

/**
 * The workspace's limits, whether an operator set them (`own`) or they're its plan's. Reads both
 * in one query, or one table at a time until both tables' migrations have run.
 */
export async function limitsSource(
  db: Db,
  workspaceId: string,
  now = Date.now(),
): Promise<{ limits: UsageLimits; own: boolean; plan: WorkspacePlan }> {
  const plans = schema.workspacePlan;
  try {
    const [row] = await db
      .select({ own: table, plan: plans.plan, endsAt: plans.endsAt, reason: plans.reason })
      .from(schema.workspace)
      .leftJoin(table, eq(table.workspaceId, schema.workspace.id))
      .leftJoin(plans, eq(plans.workspaceId, schema.workspace.id))
      .where(eq(schema.workspace.id, workspaceId))
      .limit(1);
    return resolved(row?.own ? ownOf(row.own) : null, activePlan(row, now));
  } catch (error) {
    if (!isMissingTable(error)) throw error;
  }
  const [own, plan] = await Promise.all([
    db
      .select()
      .from(table)
      .where(eq(table.workspaceId, workspaceId))
      .limit(1)
      .then(([row]) => (row ? ownOf(row) : null))
      .catch((error: unknown) => {
        if (isMissingTable(error)) return null;
        throw error;
      }),
    workspacePlan(db, workspaceId, now),
  ]);
  return resolved(own, plan);
}

/** An operator's own limits win over the plan's. */
const resolved = (own: UsageLimits | null, plan: WorkspacePlan) => ({
  limits: own ?? planUsageLimits(plan.plan),
  own: own !== null,
  plan,
});

/**
 * The paid plan that would raise the workspace's limits, or null when none would: it's on one
 * already, or an operator set its own limits, which win over any plan's.
 */
export const upgradeFor = ({ own, plan }: { own: boolean; plan: WorkspacePlan }) =>
  own || plan.plan !== "free" ? null : PLANS.paid;

/** The limits the workspace's relays count against: its own if an operator set them, otherwise its plan's. */
export async function usageLimits(db: Db, workspaceId: string): Promise<UsageLimits> {
  return (await limitsSource(db, workspaceId)).limits;
}

/** Sets the workspace's own limits (null for no limit in a window), or `null` to go back to its plan's. */
export async function setUsageLimits(
  db: Db,
  workspaceId: string,
  limits: (UsageLimits & { operatorId: string; reason: string | null }) | null,
) {
  if (!limits) {
    await db.delete(table).where(eq(table.workspaceId, workspaceId));
    return;
  }
  const row = {
    workspaceId,
    relaysPerMinute: limits.minute,
    relaysPerDay: limits.day,
    jobsPerMonth: limits.jobsPerMonth,
    operatorId: limits.operatorId,
    reason: limits.reason,
    updatedAt: new Date(),
  };
  await db.insert(table).values(row).onConflictDoUpdate({ target: table.workspaceId, set: row });
}

/**
 * A workspace's relays so far in the current minute, UTC day and UTC month, the jobs it routed to a
 * runner this month, the month before's totals, and the UTC day it last passed a limit (so it's told
 * once a day). The month fields are missing on counts saved before the usage meter
 * (src/usage-meter.ts).
 */
export type UsageCount = {
  minute: number;
  minuteCount: number;
  day: string;
  dayCount: number;
  month?: string;
  monthCount?: number;
  monthRouted?: number;
  lastMonth?: { month: string; count: number; routed: number };
  limitedDay?: string;
  /** The UTC day it last passed a soft daily limit, so operators are pinged once a day. */
  softLimitedDay?: string;
};

/** The count with one more relay at `now`, starting a window over when it has moved on. */
export function countRelay(count: UsageCount | undefined, now: number, by = 1): UsageCount {
  const minute = Math.floor(now / 60_000);
  const day = utcDayKey(now);
  const month = day.slice(0, 7);
  const sameMonth = count?.month === month;
  const lastMonth =
    !sameMonth && count?.month
      ? { month: count.month, count: count.monthCount ?? 0, routed: count.monthRouted ?? 0 }
      : undefined;
  return {
    ...count,
    minute,
    minuteCount: (count?.minute === minute ? count.minuteCount : 0) + by,
    day,
    dayCount: (count?.day === day ? count.dayCount : 0) + by,
    month,
    monthCount: (sameMonth ? (count.monthCount ?? 0) : 0) + by,
    monthRouted: sameMonth ? (count.monthRouted ?? 0) : 0,
    ...(lastMonth && { lastMonth }),
  };
}

/** The count with one more job routed to a runner at `now`. */
export function countRouted(count: UsageCount | undefined, now: number): UsageCount {
  const next = countRelay(count, now, 0);
  return { ...next, monthRouted: (next.monthRouted ?? 0) + 1 };
}

const pastDay = (count: UsageCount, limits: UsageLimits) =>
  limits.day !== null && count.dayCount > limits.day ? limits.day : null;

/** The soft daily limit `count` is past, or null. Its relays still route. */
export const overSoftLimit = (count: UsageCount, limits: UsageLimits): UsageOver | null => {
  const limit = limits.daySoft ? pastDay(count, limits) : null;
  return limit === null ? null : { window: "day", limit };
};

/** The hard limit `count` is past, the day's first, or null when it's within both. */
export function overLimit(count: UsageCount, limits: UsageLimits): UsageOver | null {
  const day = limits.daySoft ? null : pastDay(count, limits);
  if (day !== null) return { window: "day", limit: day };
  if (limits.minute !== null && count.minuteCount > limits.minute)
    return { window: "minute", limit: limits.minute };
  return null;
}

/**
 * The order a relay past a limit walks: every step but GitHub-hosted sits it out, saying why, and a
 * plain GitHub-hosted step is added at the end when the order has none, so the job still runs on its
 * `github` label. A GitHub step's own minutes limit still holds.
 */
export function limitedOrder(order: WalkOrder, over: UsageOver): WalkOrder {
  return {
    ...order,
    steps: order.steps.map((step) =>
      step.key === "github" || step.skipped ? step : { ...step, limited: over },
    ),
  };
}
