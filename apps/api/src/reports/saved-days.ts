// The heaviest reports' finished days, as job_report_day keeps them (src/ingest/job-report-days.ts):
// for each UTC day that's over, the rows the report would read from job_timing, already grouped. A
// report reads one row per finished day in its window, and only the hours around them (today, and the
// part of a day the window starts in) from job_timing.
//
// A day that isn't saved yet, or whose jobs changed since, is read from job_timing too, so the answer
// is always what reading the whole window there would give. What can change without a job changing
// (prices, a repo's visibility, a machine's name) is never saved, and each report looks it up.
import { gunzipSync, gzipSync } from "node:zlib";
import { sql } from "drizzle-orm";
import { type Db, isMissingTable, schema } from "../db/index.ts";
import { DAY_MS } from "../time.ts";
import { inWorkspace } from "./job-sql.ts";
import type { Window } from "./report-window.ts";

const saved = schema.jobReportDay;
const state = schema.jobRollupState;

/** What a report keeps of each finished day. */
export interface SavedReport<T> {
  /** Its name in job_report_day. */
  report: string;
  /** Bump when what `read` answers changes, and every day is saved again. */
  version: number;
  /** How many days back the report reads. */
  days: number;
  /** Whether catching up waits for the hourly runs, a few days each, instead of queuing its own. */
  gradual?: boolean;
  /** An installation's rows for one day. */
  read: (db: Db, installationId: number, day: Window) => Promise<T>;
}

/** A day's rows as text: gzipped JSON in base64, since D1 answers a blob as a list of numbers. */
export const pack = (rows: unknown) => gzipSync(JSON.stringify(rows)).toString("base64");

export const unpack = (text: string): unknown =>
  JSON.parse(gunzipSync(Buffer.from(text, "base64")).toString());

interface DayReads<T> {
  ofDay?: (rows: T, day: number) => T | null;
  read: (stretch: Window) => Promise<T[]>;
}

/**
 * Calls `visit` with the report's rows over `window`, in parts, oldest first: each saved day whole in
 * the window, and what `read` answers for the stretches between them. Saved days hold every job,
 * whatever the page's filters. `ofDay` can finish a saved day's rows, or answer null to have the day
 * read instead. A day is only unpacked once the one before it was visited.
 */
export async function eachSavedDay<T>(
  db: Db,
  workspaceId: string,
  report: SavedReport<T>,
  window: Window,
  { ofDay = (rows) => rows, read }: DayReads<T>,
  visit: (part: T) => Promise<void> | void,
) {
  const readBetween = async (stretch: Window) => {
    for (const part of await read(stretch)) await visit(part);
  };
  let from = window.from;
  // Days are saved oldest first and only days without jobs are passed over, so there's nothing to
  // read between two saved days unless one that can't be used is among them.
  let unread = true;
  for (const { day, rows } of await savedDays(db, workspaceId, report, window)) {
    const part = rows === null ? null : ofDay(unpack(rows) as T, day);
    if (part === null) {
      unread = true;
      continue;
    }
    if (unread && from < day) await readBetween({ from, to: day });
    await visit(part);
    from = day + DAY_MS;
    unread = false;
  }
  if (from < window.to) await readBetween({ from, to: window.to });
}

/** eachSavedDay's parts together, for a report whose days are small. */
export async function readSavedDays<T>(
  db: Db,
  workspaceId: string,
  report: SavedReport<T>,
  window: Window,
  reads: DayReads<T>,
): Promise<T[]> {
  const parts: T[] = [];
  await eachSavedDay(db, workspaceId, report, window, reads, (part) => void parts.push(part));
  return parts;
}

/**
 * The saved days whole in `window`, oldest first. `rows` is null for a day to read from job_timing:
 * one marked to build again, too long to save, or saved in another version (its place says that days
 * without jobs aren't the only ones between its neighbours).
 */
async function savedDays<T>(
  db: Db,
  workspaceId: string,
  { report, version }: SavedReport<T>,
  { from, to }: Window,
) {
  // A range of job_report_day's key, and one job_rollup_state row's short list.
  return db
    .all<{ day: number; rows: string | null }>(
      sql`
    with dirty as (select cast(marked.value as bigint) as day from ${state}, json_each(${state.dirtyDays}) as marked
      where ${inWorkspace(workspaceId, state.installationId)})
    select ${saved.day} as day,
      case when ${saved.version} = ${version} then ${saved.rows} end as rows
    from ${saved}
    where ${inWorkspace(workspaceId, saved.installationId)} and ${saved.report} = ${report}
      and ${saved.day} >= ${from} and ${saved.day} <= ${to - DAY_MS}
      and ${saved.day} not in (select day from dirty)
    union all
    select day, null from dirty where day >= ${from} and day <= ${to - DAY_MS}
    order by 1`,
    )
    .catch((error: unknown) => {
      // A deploy ahead of its migration: every day is read from job_timing.
      if (isMissingTable(error)) return [];
      throw error;
    });
}
