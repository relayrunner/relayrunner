/**
 * Saves job_report_day (src/db/schema.ts): each finished UTC day of an installation's jobs as the rows
 * the heaviest reports read for it, which src/reports/saved-days.ts reads back. Built by the job
 * rollup's runs (runJobRollup in src/ingest/job-rollup.ts), a day per run, from job_timing, with the
 * reports' own queries.
 *
 * Each report's days are saved oldest first. A day no job finished on is passed over and has no row,
 * which is how a report knows there's nothing to read for it.
 */
import { and, eq, lt, max, min, sql } from "drizzle-orm";
import { type Db, isMissingTable, schema } from "../db/index.ts";
import { log } from "../log.ts";
import { savedEstimates } from "../reports/job-estimate-days.ts";
import { finishedIn } from "../reports/job-sql.ts";
import { savedJobTimes } from "../reports/job-times.ts";
import { savedRunParts } from "../reports/run-parts.ts";
import { savedFlow } from "../reports/router-flow.ts";
import { savedSetup } from "../reports/router-setup.ts";
import { savedWeek } from "../reports/router-week-days.ts";
import { savedJobs } from "../reports/saved-jobs.ts";
import { pack, type SavedReport } from "../reports/saved-days.ts";
import { DAY_MS, utcDay } from "../time.ts";
import { lastMarked, unmarkedSince } from "./job-rollup-dirty.ts";

const saved = schema.jobReportDay;

const REPORTS: SavedReport<unknown>[] = [
  savedJobTimes,
  savedFlow,
  savedSetup,
  savedEstimates,
  savedWeek,
  savedRunParts,
  savedJobs,
];

// A report reads up to about 60 days in one query, whose answer D1 limits to 50 MB. A longer day
// stays unsaved and is read from job_timing.
const MAX_LENGTH = 700_000;

const ofReport = (installationId: number, { report }: SavedReport<unknown>) =>
  and(eq(saved.installationId, installationId), eq(saved.report, report));

/** Saves one day of a report, unless a day was marked while it was read: its jobs may have changed. */
async function saveDay(
  db: Db,
  installationId: number,
  { report, version, read }: SavedReport<unknown>,
  day: number,
) {
  const marked = await lastMarked(db, installationId);
  const packed = pack(await read(db, installationId, { from: day, to: day + DAY_MS }));
  const fits = packed.length <= MAX_LENGTH;
  if (!fits)
    log.warn("job_report_day.too_long", "a report's day is too long to save", {
      installationId,
      report,
      day,
      length: packed.length,
    });
  await db.run(sql`
    insert into ${saved} (installation_id, report, day, version, rows)
    select ${installationId}, ${report}, ${day}, ${version}, ${fits ? packed : null}
    where ${unmarkedSince(installationId, marked)}
    on conflict (installation_id, report, day)
      do update set version = excluded.version, rows = excluded.rows
      -- Most marked days turn out the same.
      where ${saved.version} <> excluded.version or ${saved.rows} is distinct from excluded.rows`);
}

/** Where saving a report has got to: the end of its newest saved day, or null before the first. */
async function savedThrough(db: Db, installationId: number, report: SavedReport<unknown>) {
  const [row] = await db
    .select({ day: max(saved.day) })
    .from(saved)
    .where(and(ofReport(installationId, report), eq(saved.version, report.version)));
  return row?.day == null ? null : row.day + DAY_MS;
}

/** The report's oldest day in [from, to) that jobs finished on and isn't saved, or null. */
async function nextUnsaved(
  db: Db,
  installationId: number,
  report: SavedReport<unknown>,
  oldest: number,
  to: number,
) {
  const from = (await savedThrough(db, installationId, report)) ?? oldest;
  const [row] = await db
    .select({ at: min(schema.jobTiming.completedAt) })
    .from(schema.jobTiming)
    .where(finishedIn(installationId, { from, to }));
  return row?.at ? utcDay(row.at.getTime()) : null;
}

// How many days a gradual report saves in one run: about 60 days take 16 hourly runs.
const GRADUAL_DAYS = 4;

/**
 * Saves each report's next unsaved day, or a gradual one's next GRADUAL_DAYS, in [floor, to), whole
 * UTC days job_timing still holds, and deletes the days it no longer reads. Returns whether more are
 * left, gradual reports aside.
 */
export async function saveNextReportDays(
  db: Db,
  installationId: number,
  floor: number,
  to: number,
): Promise<boolean> {
  let more = false;
  try {
    // One after another, so other queries get in between.
    for (const report of REPORTS) {
      const oldest = Math.max(floor, to - report.days * DAY_MS);
      await db.delete(saved).where(and(ofReport(installationId, report), lt(saved.day, oldest)));
      const next = () => nextUnsaved(db, installationId, report, oldest, to);
      let day = await next();
      for (let left = report.gradual ? GRADUAL_DAYS : 1; left > 0 && day !== null; left -= 1) {
        await saveDay(db, installationId, report, day);
        day = await next();
      }
      if (!report.gradual) more ||= day !== null;
    }
  } catch (error) {
    // A deploy ahead of its migration.
    if (!isMissingTable(error)) throw error;
  }
  return more;
}

/** Saves a day again after its jobs changed. A day saving hasn't reached is left for it. */
export async function resaveReportDay(db: Db, installationId: number, day: number, to: number) {
  try {
    for (const report of REPORTS) {
      if (day < to - report.days * DAY_MS) continue;
      const through = await savedThrough(db, installationId, report);
      if (through !== null && day < through) await saveDay(db, installationId, report, day);
    }
  } catch (error) {
    if (!isMissingTable(error)) throw error;
  }
}
