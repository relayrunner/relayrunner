import { Hono } from "hono";
import type { AppEnv } from "../app.ts";
import { requireFlag } from "../flags.ts";
import { requireUser } from "../middleware/session.ts";
import { requireWorkspace } from "../middleware/workspace.ts";
import { overviewReport } from "../reports/overview.ts";
import { requireWindow, windowDays } from "../reports/report-window.ts";
import { lastUtcDays } from "../reports/signals.ts";
import { JOB_TIMING_RETENTION_DAYS } from "../time.ts";

// The Overview page: the last ?days=N UTC days (default 30), from signal_day rollups only.
export const overviewRoutes = new Hono<AppEnv>().get(
  "/",
  requireUser,
  requireWorkspace,
  requireFlag("overview"),
  async (c) => {
    const window = requireWindow(c.req.query(), {
      maxDays: JOB_TIMING_RETENTION_DAYS,
      defaultDays: 30,
    });
    return c.json(await overviewReport(c.var.db, c.var.workspace, lastUtcDays(windowDays(window))));
  },
);
