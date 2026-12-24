import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { forgetReportCache } from "../report-cache.ts";
import { DAY_MS, HOUR_MS } from "../time.ts";
import { DAILY_READ_ROWS, readDays } from "./day-reads.ts";
import type { Window } from "./report-window.ts";

// A UTC midnight.
const ORIGIN = 20_000 * DAY_MS;
const BUSY = DAILY_READ_ROWS;

beforeEach(() => {
  const stored = new Map<string, Response>();
  vi.stubGlobal("caches", {
    default: {
      match: async (request: Request) => stored.get(request.url)?.clone(),
      put: async (request: Request, response: Response) => void stored.set(request.url, response),
    },
  });
  forgetReportCache();
});
afterEach(() => {
  vi.unstubAllGlobals();
  forgetReportCache();
});

/** Reads the window and answers the days it had to read, as [from, to] in days from ORIGIN. */
async function daysRead(
  window: Window,
  counts: number[],
  origin = ORIGIN,
  key: string[] | null = ["test"],
) {
  const read: number[][] = [];
  await readDays(
    key,
    window,
    origin,
    counts.map((rows, day) => ({ day, rows })).filter(({ rows }) => rows > 0),
    async ({ from, to }) => read.push([(from - ORIGIN) / DAY_MS, (to - ORIGIN) / DAY_MS]),
  );
  return read;
}

test("reads a quiet window at once, and an empty one not at all", async () => {
  const window = { from: ORIGIN, to: ORIGIN + 3 * DAY_MS };
  expect(await daysRead(window, [1, 2, 3])).toEqual([[0, 3]]);
  expect(await daysRead(window, [0, 0, 0])).toEqual([]);
});

test("reads a busy window a day at a time, and then only the days that gained rows", async () => {
  const window = { from: ORIGIN, to: ORIGIN + 3.5 * DAY_MS };
  expect(await daysRead(window, [BUSY, 0, 5, 7])).toEqual([
    [0, 1],
    [2, 3],
    [3, 3.5],
  ]);
  expect(await daysRead(window, [BUSY, 0, 5, 7])).toEqual([]);
  // Today goes on, and an import adds a job to a day that's over.
  expect(await daysRead(window, [BUSY, 1, 5, 9])).toEqual([
    [1, 2],
    [3, 3.5],
  ]);
});

test("never keeps a day the window starts inside, or days from an odd moment", async () => {
  const window = { from: ORIGIN + 6 * HOUR_MS, to: ORIGIN + 2 * DAY_MS };
  await daysRead(window, [BUSY, 5]);
  expect(await daysRead(window, [BUSY, 5])).toEqual([[0.25, 1]]);

  const odd = { from: ORIGIN + 1, to: ORIGIN + 1 + 2 * DAY_MS };
  await daysRead(odd, [BUSY, 5], odd.from);
  expect(await daysRead(odd, [BUSY, 5], odd.from)).toHaveLength(2);
});

test("reads quiet days next to each other together when no day is kept", async () => {
  const window = { from: ORIGIN, to: ORIGIN + 6.5 * DAY_MS };
  // The third day would bring the first part to the limit, the fourth is over it by itself.
  expect(await daysRead(window, [1, BUSY - 2, 1, BUSY, 5, 0, 7], ORIGIN, null)).toEqual([
    [0, 2],
    [2, 3],
    [3, 4],
    [4, 6.5],
  ]);
});
