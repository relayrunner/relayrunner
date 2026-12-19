import { type Context, Hono } from "hono";
import type { AppEnv } from "../app.ts";
import type { schema } from "../db/index.ts";
import { requireFlag } from "../flags.ts";
import { requireUser } from "../middleware/session.ts";
import { requireWorkspace } from "../middleware/workspace.ts";
import { readGroundboxAccount } from "../providers/connections/groundbox-account.ts";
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
  (c) => overviewResponse(c, c.var.workspace),
);

/** `workspace`'s report for the request's query, also served to the admin routes (admin.ts). */
export async function overviewResponse(
  c: Context<AppEnv>,
  { id, installationId }: Pick<typeof schema.workspace.$inferSelect, "id" | "installationId">,
) {
  const query = c.req.query();
  const window = requireWindow(query, RANGE);
  const buckets = chartBuckets(window, query.origin);
  // Groundbox's included minutes come with its Free plan, which only its connection can tell.
  const groundbox = await readGroundboxAccount(c.env, c.var.db, id);
  const plans = { groundbox: groundbox.ok ? groundbox.account.plan : null };
  return c.json(
    await overviewReport(c.var.db, id, installationId, window, buckets, Date.now(), plans),
  );
}
