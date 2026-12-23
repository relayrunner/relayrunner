/**
 * Jobs that keep finding no runner they can use. The 15-minute cron counts each workspace's relays
 * that couldn't route in the last hour (`job.unroutable` events) and keeps one health issue per
 * workspace while there are UNROUTABLE_THRESHOLD or more (src/operator/health-issues.ts). The
 * health alert sweep tells its owners and admins (src/alerts/workspace-alerts.ts), who can see why
 * on the Router page's "Couldn't route" card (src/reports/unroutable.ts).
 *
 * A paused GitHub App fails every relay too, but it has its own email
 * (src/operator/integration-issues.ts), so those relays don't count here.
 */
import { and, desc, eq, gt, gte, type SQL } from "drizzle-orm";
import { type Db, schema } from "../db/index.ts";
import { HOUR_MS } from "../time.ts";
import { byReason, mainCause } from "../reports/unroutable.ts";
import { noRunnerLead } from "../routing/routing.ts";
import {
  type HealthAlert,
  recordSweep,
  unroutableKey,
  unroutableWorkspace,
  type WorkspaceAlert,
} from "../operator/health-issues.ts";
import { countsAsUnroutable } from "./unroutable-surge.ts";

/** Relays that couldn't route in the last hour before anyone hears. */
const UNROUTABLE_THRESHOLD = 3;

/** Each workspace's relays that couldn't route since `from`, leaving out a paused App's. */
async function unroutableCounts(db: Db, from: Date) {
  const event = schema.activityEvent;
  const rows = await db
    .select({ workspaceId: event.workspaceId, data: event.data })
    .from(event)
    .where(and(eq(event.type, "job.unroutable"), gte(event.occurredAt, from)));
  const counts = new Map<string, number>();
  for (const { workspaceId, data } of rows) {
    if (!countsAsUnroutable(data)) continue;
    counts.set(workspaceId, (counts.get(workspaceId) ?? 0) + 1);
  }
  return counts;
}

/** The 15-minute check: opens or keeps an issue per workspace over the threshold, clears the rest. */
export async function sweepUnroutable(db: Db, now = new Date()) {
  const counts = await unroutableCounts(db, new Date(now.getTime() - HOUR_MS));
  const failing = [...counts]
    .filter(([, count]) => count >= UNROUTABLE_THRESHOLD)
    .map(([workspaceId, count]) => ({
      key: unroutableKey(workspaceId),
      kind: "unroutable" as const,
      error: String(count),
    }));
  await recordSweep(db, ["unroutable"], failing, new Set(), now);
}

/**
 * The unroutable-jobs problems due to be told (from sendHealthAlerts), each with the repos most of
 * the last hour's failed relays came from and their most common reason, so the email says where
 * to look. One sent because jobs piled up covers everything since the last email instead.
 */
export async function unroutableAlerts(
  db: Db,
  alerts: HealthAlert[],
  now = new Date(),
): Promise<WorkspaceAlert[]> {
  const due = alerts.flatMap((alert) =>
    alert.kind === "unroutable" && alert.state === "failing"
      ? [{ ...alert, workspaceId: unroutableWorkspace(alert.key) }]
      : [],
  );
  if (!due.length) return [];
  const hourAgo = new Date(now.getTime() - HOUR_MS);
  const event = schema.activityEvent;
  // One small index range each, so a busy workspace's surge doesn't widen the others' reads.
  const read = async (workspaceId: string, since: SQL) => {
    const rows = await db
      .select({ data: event.data, occurredAt: event.occurredAt })
      .from(event)
      .where(and(eq(event.workspaceId, workspaceId), eq(event.type, "job.unroutable"), since))
      .orderBy(desc(event.occurredAt));
    return rows.filter((row) => countsAsUnroutable(row.data));
  };
  return Promise.all(
    due.map(async ({ workspaceId, reminder, error, surgeSince }) => {
      const rows = await read(
        workspaceId,
        surgeSince ? gt(event.occurredAt, surgeSince) : gte(event.occurredAt, hourAgo),
      );
      const repos = mostCommon(
        rows.flatMap(({ data }) => (typeof data.repository === "string" ? [data.repository] : [])),
      ).slice(0, 2);
      const reasons = byReason(rows);
      const cause = mainCause(reasons, rows.length);
      // In the words of its latest job, since each job's has its own numbers.
      const message = reasons[0]?.jobs[0]?.row.data.reason;
      return {
        workspaceId,
        // News, not a reminder.
        reminder: reminder && !surgeSince,
        problem: {
          kind: "jobs-unroutable" as const,
          // What the check counted, for jobs too old to read by now.
          count: rows.length || Number(error) || 0,
          ...(surgeSince && { more: true }),
          repos,
          ...(typeof message === "string" && { reason: noRunnerLead(message) }),
          ...(cause && { cause }),
        },
      };
    }),
  );
}

// The values that appear most, most first.
function mostCommon(values: string[]) {
  const counts = new Map<string, number>();
  for (const value of values) counts.set(value, (counts.get(value) ?? 0) + 1);
  return [...counts].sort((a, b) => b[1] - a[1]).map(([value]) => value);
}
