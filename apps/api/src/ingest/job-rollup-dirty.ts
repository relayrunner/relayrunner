/**
 * Marks UTC days of the job rollup (src/ingest/job-rollup.ts) to build again, when a writer changes
 * jobs the rollup already holds: a late `completed`, a receipt's final cost, imported run history,
 * a runner's past jobs moved under its machine. Each mark is one statement that only writes when a
 * day is new to the installation's list, so callers can add it to their own batch.
 *
 * Only days the installation already built (a job before built_through) and that job_timing still
 * holds whole are marked. The rest are built from scratch anyway, or can't be built again.
 */
import { type SQL, sql } from "drizzle-orm";
import { type Db, isMissingTable, schema } from "../db/index.ts";
import { DAY_MS, HOUR_MS, RAW_RETENTION_DAYS, utcDay } from "../time.ts";

const state = schema.jobRollupState;
const t = schema.jobTiming;

/** Whole hours the rollup task builds again on every run, for jobs that finish a little late. */
export const ROLLUP_REBUILD_HOURS = 3;

/**
 * The oldest UTC day the rollup builds: the oldest one job_timing still holds whole and won't purge
 * before the next run.
 */
export const oldestRollupDay = (now: number) => utcDay(now - RAW_RETENTION_DAYS * DAY_MS) + DAY_MS;

/**
 * Marks the days of `times` (a JSON array of epoch ms, in SQL) dirty for the installations
 * `installations` names. A time counts when it is before the installation's built_through.
 */
function markTimes(db: Db, installations: SQL, times: SQL, now: number) {
  const floor = oldestRollupDay(now);
  // The new days for one state row: day starts of the times it built, not already marked.
  const fresh = sql`select distinct value - value % ${DAY_MS} as day from json_each(${times})
    where value - value % ${DAY_MS} >= ${floor} and value < ${state.builtThrough}
      and value - value % ${DAY_MS} not in (select value from json_each(${state.dirtyDays}))`;
  // An update builder, so callers can put it in a batch.
  return db
    .update(state)
    .set({
      dirtyDays: sql`(select json_group_array(day) from (
        select value as day from json_each(${state.dirtyDays}) union ${fresh} order by day))`,
    })
    .where(sql`${state.installationId} in (${installations}) and exists (${fresh})`);
}

/**
 * Runs a mark (or several), and does nothing while the rollup's tables don't exist: a deploy can
 * run before its migration lands.
 */
export async function applyMark(mark: PromiseLike<unknown> | null) {
  try {
    await mark;
  } catch (error) {
    if (!isMissingTable(error)) throw error;
  }
}

/**
 * Marks the days of jobs that finished at `completedAt` (epoch ms) dirty. A time in the last
 * ROLLUP_REBUILD_HOURS hours needs no mark, since every run builds those again: it returns null.
 */
export function markDirtyTimes(db: Db, installationId: number, completedAt: number[], now: number) {
  const settled = Math.floor(now / HOUR_MS) * HOUR_MS - ROLLUP_REBUILD_HOURS * HOUR_MS;
  const times = [...new Set(completedAt.filter((at) => at < settled))];
  if (!times.length) return null;
  return markTimes(db, sql`${installationId}`, sql`${JSON.stringify(times)}`, now);
}

/** Marks the day of one job (by job_timing id) dirty, for a write that changes it later. */
export const markJobDirty = (db: Db, jobId: number, now = Date.now()) =>
  markTimes(
    db,
    sql`select ${t.installationId} from ${t} where ${t.id} = ${jobId}`,
    sql`(select json_array(${t.completedAt}) from ${t} where ${t.id} = ${jobId})`,
    now,
  );

/** Marks the days of an installation's finished jobs that match `where` dirty. */
export const markJobsDirty = (db: Db, installationId: number, where: SQL, now = Date.now()) =>
  markTimes(
    db,
    sql`${installationId}`,
    sql`(select json_group_array(distinct ${t.completedAt} - ${t.completedAt} % ${DAY_MS})
      from ${t} where ${t.installationId} = ${installationId} and ${t.completedAt} is not null
        and ${where})`,
    now,
  );

/**
 * Marks the last `days` whole UTC days dirty for every installation: the daily safety net for a
 * writer nobody marks.
 */
export function markRecentDaysDirty(db: Db, now = Date.now(), days = 3) {
  const today = utcDay(now);
  const times = Array.from({ length: days }, (_, i) => today - (i + 1) * DAY_MS);
  return markTimes(
    db,
    sql`select ${state.installationId} from ${state}`,
    sql`${JSON.stringify(times)}`,
    now,
  );
}
