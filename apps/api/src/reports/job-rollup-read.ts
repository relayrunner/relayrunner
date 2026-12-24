/**
 * Reads the shared job rollup (src/ingest/job-rollup.ts) for a range, whatever state it's in. What
 * the rollup has built is read from its tables; the rest is built from job_timing the way the
 * rollup would build it, so a reader gets one row shape and never combines the two itself:
 *
 * - the hours or days after the installation's watermark, which is most of the range while the
 *   rollup backfills, and only the last hour or day once it's caught up;
 * - days marked dirty that the rollup hasn't built again yet.
 *
 * Hours older than JOB_ROLLUP_HOURLY_DAYS come from job_rollup_day, a UTC day a row.
 *
 * Those rows are whole hours. A report that needs totals to the millisecond sums the two itself, split
 * by unsettledStretches (src/reports/routed-jobs.ts).
 */
import { sql } from "drizzle-orm";
import { type Db, schema } from "../db/index.ts";
import { DETAIL, jobDetailRows, type JobDetailRow } from "../ingest/job-detail.ts";
import {
  DAILY,
  HOURLY,
  JOB_ROLLUP_HOURLY_DAYS,
  jobRollupRows,
  type JobRollupRow,
} from "../ingest/job-rollup.ts";
import { ROLLUP_REBUILD_HOURS } from "../ingest/job-rollup-dirty.ts";
import { selectRows } from "../ingest/job-rollup-rows.ts";
import { DAY_MS, HOUR_MS, RAW_RETENTION_DAYS, utcDay } from "../time.ts";

const state = schema.jobRollupState;

interface Watermarks {
  // Every hour before this is built; every UTC day of job_detail_day before `detail`.
  hours: number;
  detail: number;
  // Days built before the jobs in them changed, still to build again.
  dirty: Set<number>;
}

async function watermarks(db: Db, installationId: number): Promise<Watermarks> {
  const [row] = await db
    .select({
      builtThrough: sql<number>`${state.builtThrough}`,
      detailBuiltThrough: sql<number | null>`${state.detailBuiltThrough}`,
      dirtyDays: state.dirtyDays,
    })
    .from(state)
    .where(sql`${state.installationId} = ${installationId}`);
  // Nothing built yet: every row comes from job_timing.
  if (!row) return { hours: -Infinity, detail: -Infinity, dirty: new Set() };
  return {
    hours: Number(row.builtThrough),
    detail: Number(row.detailBuiltThrough ?? -Infinity),
    dirty: new Set(row.dirtyDays),
  };
}

/**
 * The stretches of [from, to) to build from job_timing: from the watermark on, and each dirty day
 * before it.
 */
function rawStretches(from: number, to: number, through: number, dirty: Set<number>) {
  const stretches: [number, number][] = [];
  for (const day of [...dirty].sort((a, b) => a - b)) {
    const start = Math.max(from, day);
    const end = Math.min(to, through, day + DAY_MS);
    if (start < end) stretches.push([start, end]);
  }
  if (Math.max(from, through) < to) stretches.push([Math.max(from, through), to]);
  return stretches;
}

/**
 * One installation's rollup rows (job_rollup_hour's shape) for the jobs that finished in [from,
 * to), every `ran` and step. `from` is taken to its hour; past JOB_ROLLUP_HOURLY_DAYS, rows are whole
 * UTC days, taken when most of the day is in the range.
 */
export async function readJobRollup(
  db: Db,
  installationId: number,
  from: number,
  to: number,
  now = Date.now(),
): Promise<JobRollupRow[]> {
  const start = Math.floor(from / HOUR_MS) * HOUR_MS;
  const { hours: through, dirty } = await watermarks(db, installationId);
  const built = Math.min(to, through);
  const cutoff = utcDay(now) - JOB_ROLLUP_HOURLY_DAYS * DAY_MS;
  const [hourRows, dayRows] = await Promise.all([
    start < built ? selectRows(db, HOURLY, installationId, start, built) : [],
    start < Math.min(built, cutoff)
      ? selectRows(db, DAILY, installationId, utcDay(start + DAY_MS / 2), Math.min(built, cutoff))
      : [],
  ]);
  // A day compaction has moved, or is moving, is read from job_rollup_day alone.
  const compacted = new Set(dayRows.map((row) => row.at));
  const rows = [
    ...dayRows.filter((row) => !dirty.has(row.at)),
    ...hourRows.filter((row) => !compacted.has(utcDay(row.at)) && !dirty.has(utcDay(row.at))),
  ];
  for (const [a, b] of rawStretches(start, to, through, dirty))
    rows.push(...(await jobRollupRows(db, installationId, a, b)));
  return rows;
}

/**
 * The stretches from `from` on whose jobs a reader takes from job_timing for exact totals, as
 * disjoint [start, end) pairs in order; job_rollup_hour holds every other hour whole. They are the
 * hours the rollup hasn't built or will build again (a job can finish in one and be recorded after
 * it was built), its dirty days, and the hours that `edges` (where the reader's windows start and
 * end) fall inside.
 */
export async function unsettledStretches(
  db: Db,
  installationId: number,
  from: number,
  edges: number[],
) {
  const { hours, dirty } = await watermarks(db, installationId);
  const stretches = rawStretches(
    from,
    Number.MAX_SAFE_INTEGER,
    hours - ROLLUP_REBUILD_HOURS * HOUR_MS,
    dirty,
  );
  for (const edge of edges) {
    const hour = edge - (edge % HOUR_MS);
    if (hour !== edge && hour >= from) stretches.push([hour, hour + HOUR_MS]);
  }
  const merged: [number, number][] = [];
  for (const [start, end] of stretches.sort((a, b) => a[0] - b[0])) {
    const last = merged.at(-1);
    if (last && start <= last[1]) last[1] = Math.max(last[1], end);
    else merged.push([start, end]);
  }
  return merged;
}

/**
 * One installation's job_detail_day rows for the jobs that finished in [from, to), a UTC day a
 * row: the days most of which are in the range, through the day `to` falls in.
 */
export async function readJobDetail(
  db: Db,
  installationId: number,
  from: number,
  to: number,
): Promise<JobDetailRow[]> {
  const start = utcDay(from + DAY_MS / 2);
  const { detail: through, dirty } = await watermarks(db, installationId);
  // Built days most of which are before `to`.
  const built = Math.min(through, utcDay(to - DAY_MS / 2) + DAY_MS);
  const rows =
    start < built
      ? (await selectRows(db, DETAIL, installationId, start, built)).filter(
          (row) => !dirty.has(row.at),
        )
      : [];
  for (const [a, b] of rawStretches(start, to, through, dirty))
    rows.push(...(await jobDetailRows(db, installationId, a, b)));
  return rows;
}

/**
 * The oldest moment an installation's rollup has jobs for: job_timing's retention, or further back
 * once job_rollup_day holds older days. A trend before it would compare with jobs that are gone.
 */
export async function rollupReachesBack(db: Db, installationId: number, now = Date.now()) {
  const [row] = await db.all<{ day: number | null; hour: number | null }>(sql`
    select
      (select min(${schema.jobRollupDay.day}) from ${schema.jobRollupDay}
        where ${schema.jobRollupDay.installationId} = ${installationId}) as day,
      (select min(${schema.jobRollupHour.hour}) from ${schema.jobRollupHour}
        where ${schema.jobRollupHour.installationId} = ${installationId}) as hour`);
  const held = [row?.day, row?.hour].filter((at) => at != null).map(Number);
  return Math.min(now - RAW_RETENTION_DAYS * DAY_MS, ...held);
}
