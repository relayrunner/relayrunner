import { AppError } from "@relayrunner/errors";
import { Hono } from "hono";
import { z } from "zod";
import type { AppEnv } from "../app.ts";
import { FAILED_CONCLUSIONS } from "../ingest/job-counts.ts";
import { JobsQuery, jobSteps, workspaceJob, workspaceJobs } from "../machines/machine-jobs.ts";
import { requireUser } from "../middleware/session.ts";
import { requireWorkspace } from "../middleware/workspace.ts";
import { jobFailure } from "../reports/job-failures.ts";

const JobId = z.coerce.number().int().positive();

// The workspace's jobs, wherever they ran, paged like a machine's own (/machines/me/jobs), for
// `relayrunner jobs --workspace`: newest first, `before` (ms, from `next`) continues, and the first
// page has the jobs running or queued now. /:jobId is one with its steps and, when it failed or GitHub
// found no runner for it, why.
export const jobRoutes = new Hono<AppEnv>()
  .get("/", requireUser, requireWorkspace, async (c) => {
    const query = JobsQuery.safeParse(c.req.query());
    if (!query.success) throw new AppError("INVALID_REQUEST");
    return c.json(await workspaceJobs(c.var.db, c.var.workspace.id, query.data));
  })
  .get("/:jobId", requireUser, requireWorkspace, async (c) => {
    const jobId = JobId.safeParse(c.req.param("jobId"));
    if (!jobId.success) throw new AppError("INVALID_REQUEST");
    const found = await workspaceJob(c.var.db, c.var.workspace.id, jobId.data);
    if (!found) throw new AppError("NOT_FOUND");
    const { conclusion, startedAt } = found.job;
    const failed = FAILED_CONCLUSIONS.includes(conclusion ?? "");
    const neverRan = conclusion === "cancelled" && !startedAt;
    const [steps, failure] = await Promise.all([
      jobSteps(c.env, found.job, found.installationId),
      // The failure reads the job's log, so it needs read access to the repo on GitHub.
      failed || neverRan
        ? jobFailure(c.var.db, c.env, c.var.workspace.id, c.var.user!.id, jobId.data).catch(
            (error) => {
              // For a job that never ran it's only extra, so the job shows without it.
              if (failed) throw error;
              return null;
            },
          )
        : null,
    ]);
    return c.json({ job: found.job, steps, failure });
  });
