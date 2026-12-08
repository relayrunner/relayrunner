// Fair-use limits on how many relays a workspace routes: per minute and per UTC day. Past either,
// the Router still answers every relay, but only GitHub-hosted runners take the job (as when an
// operator pauses routing, operator/routing-pause.ts), and each other step says why in the run's
// route walk (the `usage_limit` skip). The defaults sit well above what workspaces route today;
// an operator can set a workspace's own limits, or none, with the set_usage_limits action
// (operator/ops-actions.ts).
//
// The Router counts relays in its own storage (one Router per workspace), so a relay costs no D1
// write. The first relay past a limit in a UTC day opens a workspace health issue, which emails the
// workspace's owners and admins (src/alerts/usage-issues.ts), and pings operators.
import type { UsageOver, UsageWindow } from "@relayrunner/activity";
import { eq } from "drizzle-orm";
import { isMissingTable, schema, type Db } from "../db/index.ts";
import type { WalkOrder } from "./routing.ts";

export type UsageLimits = Record<UsageWindow, number | null>;

/** Each window's limit for a workspace without its own. */
export const DEFAULT_USAGE_LIMITS: UsageLimits = { minute: 600, day: 10_000 };

const table = schema.workspaceUsageLimit;

/** The workspace's own limits, or null when it has the defaults (or the table isn't there yet). */
export async function ownUsageLimits(db: Db, workspaceId: string) {
  try {
    const [row] = await db.select().from(table).where(eq(table.workspaceId, workspaceId)).limit(1);
    return row ?? null;
  } catch (error) {
    if (isMissingTable(error)) return null;
    throw error;
  }
}

/** The limits the workspace's relays count against. */
export async function usageLimits(db: Db, workspaceId: string): Promise<UsageLimits> {
  const own = await ownUsageLimits(db, workspaceId);
  return own ? { minute: own.relaysPerMinute, day: own.relaysPerDay } : DEFAULT_USAGE_LIMITS;
}

/** Sets the workspace's own limits (null for no limit in a window), or `null` to go back to the defaults. */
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
    operatorId: limits.operatorId,
    reason: limits.reason,
    updatedAt: new Date(),
  };
  await db.insert(table).values(row).onConflictDoUpdate({ target: table.workspaceId, set: row });
}

/** The UTC day `now` falls in, as YYYY-MM-DD. */
export const utcDay = (now: number) => new Date(now).toISOString().slice(0, 10);

/** A workspace's relays so far in the current minute and UTC day. */
export type UsageCount = { minute: number; minuteCount: number; day: string; dayCount: number };

/** The count with one more relay at `now`, starting a window over when it has moved on. */
export function countRelay(count: UsageCount | undefined, now: number): UsageCount {
  const minute = Math.floor(now / 60_000);
  const day = utcDay(now);
  return {
    minute,
    minuteCount: count?.minute === minute ? count.minuteCount + 1 : 1,
    day,
    dayCount: count?.day === day ? count.dayCount + 1 : 1,
  };
}

/** The limit `count` is past, the day's first, or null when it's within both. */
export function overLimit(count: UsageCount, limits: UsageLimits): UsageOver | null {
  if (limits.day !== null && count.dayCount > limits.day)
    return { window: "day", limit: limits.day };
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
  const steps = order.steps.map((step) =>
    step.key === "github" || step.skipped ? step : { ...step, limited: over },
  );
  const hasGithub = order.steps.some((step) => step.key === "github" && !step.skipped);
  return { ...order, steps: hasGithub ? steps : [...steps, { key: "github" }] };
}
