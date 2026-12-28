import { type Context, Hono } from "hono";
import { z } from "zod";
import type { AppEnv } from "../app.ts";
import type { schema } from "../db/index.ts";
import { requireUser } from "../middleware/session.ts";
import { requireWorkspace } from "../middleware/workspace.ts";
import { type JobSource, withJobSource } from "../reports/job-source.ts";
import {
  isFiltered,
  lastUtcDays,
  type SignalFilter,
  signalRuns,
  signalsReport,
  utcDaysOf,
} from "../reports/signals.ts";
import { requireWindow, windowDays } from "../reports/report-window.ts";
import { JOB_TIMING_RETENTION_DAYS } from "../time.ts";
import { AppError } from "@relayrunner/errors";
import { type SignalId, SIGNALS } from "@relayrunner/api-types";

const value = z.string().trim().min(1).max(300).optional();

// The page's filter: ?person=, ?repo=, ?workflow=, ?branch=, ?trigger= (an event name, or
// "rerun") and ?path= (a folder a pull request changed), each a Breakdown value.
const FilterQuery = z.object({
  person: value,
  repo: value,
  workflow: value,
  branch: value,
  trigger: value,
  path: value,
});

function parseFilter(query: Record<string, string>): SignalFilter {
  const parsed = FilterQuery.safeParse(query);
  if (!parsed.success) throw new AppError("INVALID_REQUEST");
  const { repo, ...rest } = parsed.data;
  return { ...rest, repository: repo };
}

// The page's UTC days: the last ?days=N (default 30), today included, or the days nearest a
// ?from=&to= calendar range (with ?priorFrom= for the filter's trend).
function days(query: Record<string, string>) {
  const options = { maxDays: JOB_TIMING_RETENTION_DAYS, defaultDays: 30 };
  const window = requireWindow(query, options);
  return query.from === undefined ? lastUtcDays(windowDays(window)) : utcDaysOf(window);
}

/** `workspace`'s signals for the request's query, also served to the admin routes (admin.ts). */
export async function signalsResponse(
  c: Context<AppEnv>,
  workspace: typeof schema.workspace.$inferSelect,
) {
  const query = c.req.query();
  const breakdown = query.breakdown !== "0";
  const filter = parseFilter(query);
  const range = days(query);
  const report = (source?: JobSource) =>
    signalsReport(c.var.db, workspace, range, { breakdown, filter, source });
  // Unfiltered, the page reads only the days the hourly task saved, which are in D1.
  return c.json(await (isFiltered(filter) ? fromJobs(c, filter, report) : report()));
}

// D1 for the admin routes, which have no workspace of their own to check the flag for, and for a
// page filtered by folder: the folders pull requests changed aren't in Postgres.
const fromJobs = <T>(
  c: Context<AppEnv>,
  filter: SignalFilter,
  report: (source?: JobSource) => Promise<T>,
) => (c.var.workspace && !filter.path ? withJobSource(c, report) : report());

// One signal row: ?signal=, with the row's ?in= repo and ?subject=.
const RowQuery = z.object({
  signal: z.enum(Object.keys(SIGNALS) as [SignalId, ...SignalId[]]),
  in: z.string().min(1).max(300),
  subject: z.string().min(1).max(500),
});

// The Signals page: what is making the workspace's CI slow, costly or busier than it needs to be,
// over a range of days (see days() above), from the hourly rollup (src/reports/signals.ts). ?breakdown=0
// leaves out the Breakdown, for agents that only want the signals. A filter narrows the page to
// its runs over at most the last 30 days, and adds its trend.
export const signalRoutes = new Hono<AppEnv>()
  .get("/", requireUser, requireWorkspace, (c) => signalsResponse(c, c.var.workspace))
  // The runs behind one signal row, newest first, within the page's filter.
  .get("/runs", requireUser, requireWorkspace, async (c) => {
    const query = c.req.query();
    const row = RowQuery.safeParse(query);
    if (!row.success) throw new AppError("INVALID_REQUEST");
    const { signal, in: repository, subject } = row.data;
    const range = days(query);
    const filter = parseFilter(query);
    const { installationId } = c.var.workspace;
    const report = (source?: JobSource) =>
      signalRuns(c.var.db, installationId, { signal, repository, subject }, range, {
        filter,
        source,
      });
    return c.json(await fromJobs(c, filter, report));
  });
