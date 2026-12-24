// Reads a busy workspace's rows a day at a time. D1 runs one query at a time, so a read over weeks of
// a busy workspace's rows holds up webhooks and picks until it ends. A query per day lets them
// in between, and each day's rows are kept, so the next load reads only the days that changed.
//
// A kept day is found by how many rows it held. The tables read this way only gain rows inside a
// window (what these reports read of a finished job or a pick is never rewritten), so a day with the
// same count has the same rows, and one that gained some (imported history, a late webhook) is read
// again. The answer is always what one query over the whole window would give.
import { cached } from "../report-cache.ts";
import { DAY_MS, HOUR_MS } from "../time.ts";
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
 * is each one's rows in the window. `key` names the report and whose rows it reads.
 */
export async function readDays<T>(
  key: unknown[],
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
    const whole = part.from === start && start % QUARTER_MS === 0;
    answers.push(
      await (whole
        ? cached(JSON.stringify([...key, start, rows]), KEPT_MS, () => read(part))
        : read(part)),
    );
  }
  return answers;
}
