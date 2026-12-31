// The hourly cleanup of the Activity page's tables, which grow with every run: workflow_job,
// native_check_job, activity_event, route_decision and its hourly counts keep
// JOB_TIMING_RETENTION_DAYS, as far back as the Usage page reads (it sums free checks from
// activity_event). Each workspace's first machine event and first run routed to a machine stay,
// because Admin › Workspaces shows when those first happened.
import { purgeBefore } from "./purge.ts";
import { DAY_MS, JOB_TIMING_RETENTION_DAYS } from "../time.ts";
import { inArray, sql } from "drizzle-orm";
import { type Db, isMissingTable, schema } from "../db/index.ts";

const { activityEvent, nativeCheckJob, routeDecision, routeDecisionHour, workflowJob } = schema;

/** Drops Activity rows past retention. Returns how many rows went. */
export async function purgeOldActivity(db: Db, now = Date.now()): Promise<number> {
  const cutoff = new Date(now - JOB_TIMING_RETENTION_DAYS * DAY_MS);
  // A job's own events go with it (activity_event.job_id cascades). Naming both kinds lets
  // workflow_job_kind_created_idx answer the date range.
  const jobs = await purgeBefore(
    db,
    workflowJob,
    workflowJob.githubCreatedAt,
    cutoff,
    inArray(workflowJob.kind, ["pick", "job"]),
  );
  // activity_event ids grow with time, so the oldest event still kept bounds the rest by id.
  // Walking the ids from the oldest reads only the rows about to go. `not indexed` keeps SQLite
  // from skip-scanning activity_event_type_time_idx instead, which reads every kept row.
  const [firstKept] = await db.all<{ id: number }>(sql`
    select id from ${activityEvent} not indexed
    where ${activityEvent.occurredAt} >= ${cutoff.getTime()}
    order by id limit 1`);
  // Only events past retention are read for the first of each workspace: a later first isn't going.
  const events = firstKept
    ? await purgeBefore(
        db,
        activityEvent,
        activityEvent.id,
        firstKept.id,
        sql`${activityEvent.id} not in (select min(${activityEvent.id}) from ${activityEvent}
          where ${inArray(activityEvent.type, ["machine.enrolled", "machine.connected"])}
            and ${activityEvent.occurredAt} < ${cutoff.getTime()}
          group by ${activityEvent.workspaceId})`,
      )
    : 0;
  const decisions = await purgeBefore(
    db,
    routeDecision,
    routeDecision.createdAt,
    cutoff,
    sql`${routeDecision.id} not in (select min(${routeDecision.id}) from ${routeDecision}
      where ${routeDecision.step} = 'machine' and ${routeDecision.createdAt} < ${cutoff.getTime()}
      group by ${routeDecision.workspaceId})`,
  );
  // A deploy ahead of its migration.
  const noneIfMissing = (error: unknown) => {
    if (isMissingTable(error)) return 0;
    throw error;
  };
  const hours = await purgeBefore(db, routeDecisionHour, routeDecisionHour.hour, cutoff).catch(
    noneIfMissing,
  );
  const checks = await purgeBefore(db, nativeCheckJob, nativeCheckJob.createdAt, cutoff).catch(
    noneIfMissing,
  );
  return jobs + events + decisions + hours + checks;
}

/** Drops cached AI answers past their expiry (src/ai/classify.ts). */
export async function purgeExpiredAiAnswers(db: Db, now = Date.now()): Promise<number> {
  return purgeBefore(db, schema.aiCache, schema.aiCache.expiresAt, new Date(now));
}
