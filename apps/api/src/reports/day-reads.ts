// Reads a busy workspace's rows a day at a time. D1 runs one query at a time, so a read over weeks of
// a busy workspace's rows holds up webhooks and picks until it ends. A query per day, or per few quiet
// days, lets them in between. A report whose rows are never rewritten can also keep each day's, so the
// next load reads only the days that changed.
//
// A kept day is found by how many rows it held. Its table only gains rows inside a window, so a day
// with the same count has the same rows, and one that gained some (imported history, a late webhook)
// is read again. The answer is always what one query over the whole window would give.
import { sql } from "drizzle-orm";
import type { SQLiteColumn } from "drizzle-orm/sqlite-core";
import { schema } from "../db/index.ts";
import { cached } from "../report-cache.ts";
import { DAY_MS, HOUR_MS } from "../time.ts";
import { inWorkspace } from "./job-sql.ts";
import type { JobSource } from "./job-source.ts";
import type { Window } from "./report-window.ts";

/** Windows with fewer rows than this are read with one query, which is quick enough. */
export const DAILY_READ_ROWS = 5_000;
// How long a day's rows are kept. A day that changes is never read from here again.
const KEPT_MS = 14 * DAY_MS;
// Every time zone's midnight is on a quarter hour. A window that starts anywhere else starts
// somewhere new on each load, so its days would never be found again.
const QUARTER_MS = HOUR_MS / 4;

/** How many rows a day holds, `day` counted from the window's origin. (An hour, in readJobsByHour.) */
export interface DayCount {
  day: number;
  rows: number;
}

/** Days read together, from the start of `day` to the start of `end`. */
type Part = DayCount & { end: number };

const eachDay = (counts: DayCount[]): Part[] =>
  counts.map((count) => ({ ...count, end: count.day + 1 })).sort((a, b) => a.day - b.day);

/** The days in as few parts as stay under DAILY_READ_ROWS. A day with more is a part of its own. */
function quickParts(counts: DayCount[]): Part[] {
  const parts: Part[] = [];
  for (const next of eachDay(counts)) {
    const last = parts.at(-1);
    if (last && last.rows + next.rows < DAILY_READ_ROWS) {
      last.end = next.end;
      last.rows += next.rows;
    } else parts.push(next);
  }
  return parts;
}

/**
 * What `read` answers for each day of `window` that holds rows, oldest first, or for the whole
 * window at once when it holds few. Days start at `origin`, at or before the window's start; `counts`
 * is each one's rows in the window. `key` names the report and whose rows it reads, or is null for
 * rows that can change later: no day is kept then, and quiet days next to each other are read
 * together.
 */
export async function readDays<T>(
  key: unknown[] | null,
  window: Window,
  origin: number,
  counts: DayCount[],
  read: (window: Window) => Promise<T>,
  unitMs = DAY_MS,
): Promise<T[]> {
  const total = counts.reduce((sum, { rows }) => sum + rows, 0);
  if (total === 0) return [];
  if (total < DAILY_READ_ROWS) return [await read(window)];
  const answers: T[] = [];
  // One after another: together they would queue up in D1 as one long read does.
  for (const { day, end, rows } of key ? eachDay(counts) : quickParts(counts)) {
    const start = origin + day * unitMs;
    const part = {
      from: Math.max(start, window.from),
      to: Math.min(origin + end * unitMs, window.to),
    };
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

// A workspace's rows of a table, by `at`: the time column of an index that starts with the table's
// installation, so they're counted from the index alone. No day is kept.
const byDay =
  (table: typeof schema.jobTiming | typeof schema.workflowRun, at: SQLiteColumn, unitMs = DAY_MS) =>
  async <T>(
    source: JobSource,
    window: Window,
    read: (window: Window) => Promise<T>,
  ): Promise<T[]> => {
    // A unit or less is one read however many rows it holds, so there is nothing to count.
    if (window.to - window.from <= unitMs) return [await read(window)];
    const counts = await source.all<DayCount>(sql`
      select cast((${at} - ${window.from}) / ${unitMs} as integer) as day, count(*) as rows
      from ${table}
      where ${inWorkspace(source.owner, table.installationId)} and ${at} >= ${window.from}
        and ${at} < ${window.to}
      group by 1`);
    return readDays(null, window, window.from, counts, read, unitMs);
  };

/**
 * What `read` answers for the source's finished jobs in `window`, a day or a few at a time when
 * there are many. A job's machine can be set later (a runner added after it ran), and so can its
 * run's row and its repo's visibility, so no day is kept.
 */
export const readJobsByDay = byDay(schema.jobTiming, schema.jobTiming.completedAt);

/** The same an hour or a few at a time, for a read that is slow over a single busy day. */
export const readJobsByHour = byDay(schema.jobTiming, schema.jobTiming.completedAt, HOUR_MS);

/**
 * The same for the source's runs (workflow_run) last updated in `window`. A run moves to a later
 * day when it's updated, so one that's updated during the read can be in two answers, the later one
 * newer.
 */
export const readRunsByDay = byDay(schema.workflowRun, schema.workflowRun.githubUpdatedAt);
