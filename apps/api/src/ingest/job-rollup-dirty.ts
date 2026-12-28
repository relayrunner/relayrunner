/**
 * Marks UTC days of the job rollup (src/ingest/job-rollup.ts) to build again, when a writer changes
 * jobs the rollup already holds: a late `completed`, a receipt's final cost, imported run history,
 * a runner's past jobs moved under its machine. Each mark is one statement, so callers can add it to
 * the batch that changes the jobs.
 *
 * A mark also moves the row's updated_at, which nothing else does: whoever builds something from a
 * day's jobs reads it first (lastMarked), and keeps what it built only if no mark came since.
 *
 * Only days the installation already built (a job before built_through) and that job_timing still
 * holds whole are marked. The rest are built from scratch anyway, or can't be built again.
 */
import { type SQL, sql } from "drizzle-orm";
import { numbersIn } from "../db/values.ts";
import type { BatchItem } from "drizzle-orm/batch";
import { type Db, isMissingTable, schema } from "../db/index.ts";
import { DAY_MS, HOUR_MS, RAW_RETENTION_DAYS, utcDay } from "../time.ts";

const state = schema.jobRollupState;
const t = schema.jobTiming;

/** Whole hours the rollup task builds again on every run, for jobs that finish a little late. */
export const ROLLUP_REBUILD_HOURS = 3;

/** Whole UTC days the daily safety net marks (markRecentDaysDirty). */
export const SAFETY_NET_DAYS = 3;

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
  // The days for one state row: day starts of the times it built.
  const days = sql`select value - value % ${DAY_MS} as day from ${numbersIn(times)} as finished
    where value - value % ${DAY_MS} >= ${floor} and value < ${state.builtThrough}`;
  // An update builder, so callers can put it in a batch.
  return db
    .update(state)
    .set({
      dirtyDays: sql`(select json_group_array(day) from (
        select value as day from ${numbersIn(state.dirtyDays)} as dirty union ${days}
        order by day) as marked)`,
      updatedAt: sql`max(${state.updatedAt} + 1, ${now})`,
    })
    .where(sql`${state.installationId} in (${installations}) and exists (${days})`);
}

/** When a day of the installation's was last marked, in epoch ms, or null before its first run. */
export async function lastMarked(db: Db, installationId: number) {
  const [row] = await db
    .select({ at: sql<number>`${state.updatedAt}` })
    .from(state)
    .where(sql`${state.installationId} = ${installationId}`);
  return row?.at ?? null;
}

/** Whether no day was marked since lastMarked answered `at`, in the statement that writes. */
export const unmarkedSince = (installationId: number, at: number | null) =>
  sql`(select ${state.updatedAt} from ${state} where ${state.installationId} = ${installationId}) is not distinct from ${at}`;

/** For an update of the state row that isn't a mark. */
export const NOT_A_MARK = { updatedAt: sql`${state.updatedAt}` };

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
 * Runs a mark and the write it's for together, so neither lands without the other, and answers the
 * write. The mark goes first, since it can look for jobs the write changes.
 */
export async function writeMarked<W extends BatchItem<"sqlite"> & PromiseLike<unknown>>(
  db: Db,
  mark: BatchItem<"sqlite"> | null,
  write: W,
): Promise<Awaited<W>> {
  if (!mark) return await write;
  try {
    return (await db.batch([mark, write]))[1] as Awaited<W>;
  } catch (error) {
    // As applyMark.
    if (!isMissingTable(error)) throw error;
    return await write;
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
    sql`(select json_group_array(${t.completedAt}) from ${t} where ${t.id} = ${jobId})`,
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
export function markRecentDaysDirty(db: Db, now = Date.now(), days = SAFETY_NET_DAYS) {
  const today = utcDay(now);
  const times = Array.from({ length: days }, (_, i) => today - (i + 1) * DAY_MS);
  return markTimes(
    db,
    sql`select ${state.installationId} from ${state}`,
    sql`${JSON.stringify(times)}`,
    now,
  );
}
