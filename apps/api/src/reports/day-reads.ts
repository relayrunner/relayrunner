// Reads a busy workspace's rows a day at a time. D1 runs one query at a time, so a read over weeks of
// a busy workspace's rows holds up webhooks and picks until it ends. A query per day lets them
// in between. A report whose rows are never rewritten can also keep each day's, so the next load
// reads only the days that changed.
//
// A kept day is found by how many rows it held. Its table only gains rows inside a window, so a day
// with the same count has the same rows, and one that gained some (imported history, a late webhook)
// is read again. The answer is always what one query over the whole window would give.
import { sql } from "drizzle-orm";
import { type Db, schema } from "../db/index.ts";
import { cached } from "../report-cache.ts";
import { DAY_MS, HOUR_MS } from "../time.ts";
import { inWorkspace } from "./job-sql.ts";
import type { Window } from "./report-window.ts";

/** Windows with fewer rows than this are read with one query, which is quick enough. */
export const DAILY_READ_ROWS = 5_000;
// How long a day's rows are kept. A day that changes is never read from here again.
const KEPT_MS = 14 * DAY_MS;
// Every time zone's midnight is on a quarter hour. A window that starts anywhere else starts
// somewhere new on each load, so its days would never be found again.
const QUARTER_MS = HOUR_MS / 4;

/** How many rows a day holds, `day` counted from the window's origin. */
export interface DayCount {
  day: number;
  rows: number;
}

/**
 * What `read` answers for each day of `window` that holds rows, oldest first, or for the whole
 * window at once when it holds few. Days start at `origin`, at or before the window's start; `counts`
 * is each one's rows in the window. `key` names the report and whose rows it reads, or is null for
 * rows that can change later, so that no day is kept.
 */
export async function readDays<T>(
  key: unknown[] | null,
  window: Window,
  origin: number,
  counts: DayCount[],
  read: (window: Window) => Promise<T>,
): Promise<T[]> {
  const total = counts.reduce((sum, { rows }) => sum + rows, 0);
  if (total === 0) return [];
  if (total < DAILY_READ_ROWS) return [await read(window)];
  const answers: T[] = [];
  // One after another: together they would queue up in D1 as one long read does.
  for (const { day, rows } of [...counts].sort((a, b) => a.day - b.day)) {
    const start = origin + day * DAY_MS;
    const part = { from: Math.max(start, window.from), to: Math.min(start + DAY_MS, window.to) };
    // A day the window starts inside loses rows as the window moves, so its count can't name it.
    const whole = key && part.from === start && start % QUARTER_MS === 0;
    answers.push(
      await (whole
        ? cached(JSON.stringify([...key, start, rows]), KEPT_MS, () => read(part))
        : read(part)),
    );
  }
  return answers;
}

/**
 * What `read` answers for the workspace's finished jobs in `window`, a day at a time when there are
 * many. No day is kept: a job's machine can be set later (a runner added after it ran), and so can
 * its run's row and its repo's visibility.
 */
export async function readJobsByDay<T>(
  db: Db,
  workspaceId: string,
  window: Window,
  read: (window: Window) => Promise<T>,
): Promise<T[]> {
  // A day or less is one read however many jobs it holds, so there is nothing to count.
  if (window.to - window.from <= DAY_MS) return [await read(window)];
  const { completedAt } = schema.jobTiming;
  // From job_timing_installation_idx alone.
  const counts = await db.all<DayCount>(sql`
    select cast((${completedAt} - ${window.from}) / ${DAY_MS} as integer) as day, count(*) as rows
    from ${schema.jobTiming}
    where ${inWorkspace(workspaceId)} and ${completedAt} >= ${window.from}
      and ${completedAt} < ${window.to}
    group by 1`);
  return readDays(null, window, window.from, counts, read);
}
