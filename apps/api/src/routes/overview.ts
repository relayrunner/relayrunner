import { type Context, Hono } from "hono";
import type { AppEnv } from "../app.ts";
import { eq } from "drizzle-orm";
import { schema } from "../db/index.ts";
import { requireFlag } from "../flags.ts";
import { requireUser } from "../middleware/session.ts";
import { requireWorkspace } from "../middleware/workspace.ts";
import { type JobSource, withJobSource } from "../reports/job-source.ts";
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
  (c) => withJobSource(c, (source) => overviewResponse(c, c.var.workspace, source)),
);

/**
 * `workspace`'s report for the request's query, also served to the admin routes (admin.ts), which
 * read single jobs from D1.
 */
export async function overviewResponse(
  c: Context<AppEnv>,
  { id, installationId }: Pick<typeof schema.workspace.$inferSelect, "id" | "installationId">,
  source?: JobSource,
) {
  const query = c.req.query();
  const window = requireWindow(query, RANGE);
  const buckets = chartBuckets(window, query.origin);
  // A provider's included minutes can depend on its plan, which only its connection knows.
  const connections = await c.var.db
    .select({ provider: schema.providerConnection.provider, plan: schema.providerConnection.plan })
    .from(schema.providerConnection)
    .where(eq(schema.providerConnection.workspaceId, id));
  const plans = Object.fromEntries(connections.map((row) => [row.provider, row.plan]));
  return c.json(
    await overviewReport(c.var.db, id, installationId, window, buckets, Date.now(), plans, source),
  );
}
