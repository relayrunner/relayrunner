import { Hono } from "hono";
import type { AppEnv } from "../app.ts";
import { requireFlag } from "../flags.ts";
import { requireUser } from "../middleware/session.ts";
import { requireWorkspace } from "../middleware/workspace.ts";
import { overviewReport } from "../reports/overview.ts";
import { chartBuckets, requireWindow } from "../reports/report-window.ts";
import { JOB_ROLLUP_HOURLY_DAYS } from "../ingest/job-rollup.ts";

// As far back as the job rollup keeps hours and job_detail_day keeps days.
const RANGE = { maxDays: JOB_ROLLUP_HOURLY_DAYS, defaultDays: 30 };

// The Overview page (src/reports/overview.ts): ?from=&to= (with ?priorFrom= for the trend) or the
// last ?days=N (default 30), a bar a day from ?origin= (the reader's midnight), or a week past a
// month.
export const overviewRoutes = new Hono<AppEnv>().get(
  "/",
  requireUser,
  requireWorkspace,
  requireFlag("overview"),
  async (c) => {
    const query = c.req.query();
    const window = requireWindow(query, RANGE);
    const buckets = chartBuckets(window, query.origin);
    const { id, installationId } = c.var.workspace;
    return c.json(await overviewReport(c.var.db, id, installationId, window, buckets));
  },
);
