import { Hono } from "hono";
import type { AppEnv } from "../app.ts";
import { requireFlag } from "../flags.ts";
import { requireUser } from "../middleware/session.ts";
import { requireWorkspace } from "../middleware/workspace.ts";
import { overviewReport } from "../reports/overview.ts";
import { chartBuckets, requireWindow } from "../reports/report-window.ts";
import { RAW_RETENTION_DAYS } from "../time.ts";

// As far back as single jobs go: the page's percentiles and per-job spend read them.
const RANGE = { maxDays: RAW_RETENTION_DAYS, defaultDays: 30 };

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
    return c.json(await overviewReport(c.var.db, c.var.workspace.id, window, buckets));
  },
);
