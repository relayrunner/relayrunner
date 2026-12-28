/**
 * Jobs that can't be routed piling up after their first email. That email goes out at 3 jobs, and
 * its first reminder waits two days, so a problem that turns away a hundred jobs the same morning
 * needs a second one sooner. It takes the first reminder's place, so nobody gets more emails.
 */
import { and, count, eq, gt, gte } from "drizzle-orm";
import { type Db, schema } from "../db/index.ts";
import { leadReason } from "../reports/unroutable.ts";
import { HOUR_MS } from "../time.ts";

/** Jobs since the first email that count as much worse: this many times what it said, at least MIN. */
const TIMES = 5;
const MIN = 25;

/** Whether a failed relay counts: a paused App has its own email (operator/integration-issues.ts). */
export function countsAsUnroutable(data: Record<string, unknown>) {
  const reason = leadReason(data);
  return reason !== null && reason.reason !== "install_suspended";
}

/**
 * Whether far more jobs couldn't route since the workspace was emailed at `alertedAt` than in the
 * hour that email covered. Counts from the index first, so most checks never read the events.
 */
export async function hasUnroutableSurge(db: Db, workspaceId: string, alertedAt: Date) {
  const event = schema.activityEvent;
  const unroutable = and(eq(event.workspaceId, workspaceId), eq(event.type, "job.unroutable"));
  const [row] = await db
    .select({ count: count() })
    .from(event)
    .where(and(unroutable, gt(event.occurredAt, alertedAt)));
  if (!row || row.count < MIN) return false;

  const rows = await db
    .select({ data: event.data, occurredAt: event.occurredAt })
    .from(event)
    .where(and(unroutable, gte(event.occurredAt, new Date(alertedAt.getTime() - HOUR_MS))));
  const counted = rows.filter((row) => countsAsUnroutable(row.data));
  const since = counted.filter((row) => row.occurredAt > alertedAt).length;
  const told = counted.length - since;
  return since >= Math.max(MIN, TIMES * told);
}
