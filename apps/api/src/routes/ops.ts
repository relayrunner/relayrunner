/**
 * Routes for the operator MCP server (apps/ops), which calls them over a service binding with the
 * operator's OAuth access token. requireOpsOperator checks the token and the operator role on every
 * call (middleware/ops.ts). Reads (operator/ops-lookups.ts), and changes that preview first and
 * apply only with the preview's confirmation token (operator/ops-actions.ts).
 */
import { AppError } from "@relayrunner/errors";
import { type Context, Hono } from "hono";
import { z } from "zod";
import type { AppEnv } from "../app.ts";
import { createReplicaDb, schema } from "../db/index.ts";
import { userGitHubToken } from "../github/installations.ts";
import { requireOpsOperator } from "../middleware/ops.ts";
import {
  digestFor,
  findUsers,
  findWorkspaces,
  installHealth,
  jobTrace,
  opsRouting,
  opsStatus,
} from "../operator/ops-lookups.ts";
import { listProblems, MAX_PROBLEMS, PROBLEM_CODES } from "../operator/problems.ts";
import { stuckJobs, trimStuckJobs } from "../operator/stuck-jobs.ts";
import { listDeadLetters } from "../ingest/dead-letters.ts";
import { listFlags } from "../operator/flag-admin.ts";
import { isOpsAction, opsAuditLog, runOpsAction } from "../operator/ops-actions.ts";
import { FEEDBACK_STATUSES, listFeedback } from "../operator/feedback-review.ts";
import { feedbackEvents, parseFeedbackCursor } from "../operator/feedback-events.ts";
import {
  FEEDBACK_EVENT,
  subscribeWebhook,
  unsubscribeWebhook,
} from "../operator/event-webhooks.ts";

const Search = z.object({ q: z.string().trim().min(2).max(200) });
const Trace = z.object({
  job: z.coerce.number().int().positive().optional(),
  run: z.coerce.number().int().positive().optional(),
});
const workspaceFilter = z.string().min(1).max(100).optional();
const Problems = z.object({
  code: z.enum(PROBLEM_CODES).optional(),
  workspace: workspaceFilter,
  limit: z.coerce.number().int().min(1).max(100).default(MAX_PROBLEMS),
});
const Stuck = z.object({
  workspace: workspaceFilter,
  limit: z.coerce.number().int().min(1).max(100).default(20),
});
const Digest = z.object({
  kind: z.enum(["daily", "weekly"]).default("daily"),
  day: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .optional(),
});

const DeadLetters = z.object({
  event: z.string().min(1).max(100).optional(),
  repository: z.string().min(1).max(200).optional(),
  cursor: z.string().max(20).optional(),
  limit: z.coerce.number().int().min(1).max(50).default(20),
});
const isoDate = z.iso
  .datetime({ offset: true })
  .transform((value) => new Date(value))
  .optional();
const Feedback = z.object({
  since: isoDate,
  until: isoDate,
  source: z.enum(schema.feedback.source.enumValues).optional(),
  workspace: z.string().min(1).max(100).optional(),
  status: z.enum(FEEDBACK_STATUSES).optional(),
  operators: z.stringbool().default(false),
  limit: z.coerce.number().int().min(1).max(100).default(30),
});
const Subscription = z.object({
  name: z.literal(FEEDBACK_EVENT),
  arguments: z
    .object({ source: z.enum(schema.feedback.source.enumValues).optional() })
    .strict()
    .default({}),
  url: z.string().min(1).max(2000),
});
const Subscribe = Subscription.extend({
  secret: z.string().min(1).max(200),
  cursor: z.string().min(1).max(200).nullable().default(null),
  maxAgeMs: z.number().int().min(0).optional(),
  ttlMs: z.number().int().min(0).nullable().optional(),
});
const FeedbackEvents = z.object({
  after: z.string().min(1).max(200).optional(),
  max_age_ms: z.coerce.number().int().min(0).optional(),
  source: z.enum(schema.feedback.source.enumValues).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
});
const Audit = z.object({ limit: z.coerce.number().int().min(1).max(100).default(20) });
const ActionBody = z.object({
  args: z.unknown().optional(),
  confirm: z.string().min(1).max(200).optional(),
});

function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new AppError("INVALID_REQUEST");
  return parsed.data;
}

// The operator's own GitHub token, read only if a login must be looked up. Null when
// it can't be had: the answer then gives GitHub account ids only.
const operatorGitHubToken = (c: Context<AppEnv>) => () =>
  userGitHubToken(c.var.auth, c.var.db, c.var.operator.id).catch(() => null);

export const opsRoutes = new Hono<AppEnv>()
  .use("*", requireOpsOperator)
  // Who is calling: apps/ops checks this first, and rate-limits by it.
  .get("/me", (c) => c.json({ userId: c.var.operator.id }))
  // The heavy reports read with createReplicaDb, so they can stay off the primary that webhooks use.
  .get("/status", async (c) => c.json(await opsStatus(c.env, createReplicaDb(c.env.DB))))
  .get("/problems", async (c) => {
    const { code, workspace, limit } = parse(Problems, c.req.query());
    return c.json(await listProblems(c.var.db, { code, workspaceId: workspace, limit }));
  })
  .get("/stuck-jobs", async (c) => {
    const { workspace, limit } = parse(Stuck, c.req.query());
    const stuck = await stuckJobs(c.env, createReplicaDb(c.env.DB), workspace);
    return c.json(trimStuckJobs(stuck, limit));
  })
  .get("/workspaces", async (c) =>
    c.json(await findWorkspaces(c.var.db, parse(Search, c.req.query()).q)),
  )
  .get("/users", async (c) =>
    c.json(await findUsers(c.var.db, parse(Search, c.req.query()).q, operatorGitHubToken(c))),
  )
  .get("/integrations", async (c) => c.json(await installHealth(c.var.db)))
  .get("/routing", async (c) =>
    c.json(await opsRouting(c.env, createReplicaDb(c.env.DB), c.req.query("range"))),
  )
  .get("/trace", async (c) => {
    const { job, run } = parse(Trace, c.req.query());
    if ((job === undefined) === (run === undefined)) {
      throw new AppError("INVALID_REQUEST", { message: "Pass a job id or a run id, not both." });
    }
    return c.json(await jobTrace(c.var.db, { jobId: job, runId: run }));
  })
  .get("/digest", async (c) =>
    c.json(await digestFor(c.env, createReplicaDb(c.env.DB), parse(Digest, c.req.query()))),
  )
  .get("/dead-letters", async (c) => {
    const { event, repository, cursor, limit } = parse(DeadLetters, c.req.query());
    return c.json(
      await listDeadLetters(c.env.DEAD_LETTERS, { cursor, limit, filter: { event, repository } }),
    );
  })
  .get("/feedback", async (c) =>
    c.json(
      await listFeedback(c.env, c.var.db, parse(Feedback, c.req.query()), operatorGitHubToken(c)),
    ),
  )
  // New feedback after a cursor, for the operator server's `feedback.received` event.
  .get("/feedback/events", async (c) => {
    const query = parse(FeedbackEvents, c.req.query());
    const after = query.after ? parseFeedbackCursor(query.after) : null;
    if (query.after && !after)
      throw new AppError("INVALID_REQUEST", { message: "That cursor isn't valid." });
    return c.json(
      await feedbackEvents(c.env, c.var.db, {
        after,
        maxAgeMs: query.max_age_ms,
        source: query.source,
        limit: query.limit,
      }),
    );
  })
  .post("/events/subscribe", async (c) => {
    const input = parse(Subscribe, await c.req.json().catch(() => null));
    return c.json(await subscribeWebhook(c.env, c.var.db, c.var.operator.id, input));
  })
  .post("/events/unsubscribe", async (c) => {
    const input = parse(Subscription, await c.req.json().catch(() => null));
    await unsubscribeWebhook(c.var.db, c.var.operator.id, input);
    return c.json({});
  })
  .get("/flags", async (c) => c.json(await listFlags(c.env, c.var.db)))
  .get("/audit", async (c) =>
    c.json(await opsAuditLog(c.var.db, parse(Audit, c.req.query()).limit)),
  )
  .post("/actions/:action", async (c) => {
    const name = c.req.param("action");
    if (!isOpsAction(name)) throw new AppError("NOT_FOUND");
    const { args, confirm } = parse(ActionBody, await c.req.json().catch(() => null));
    const ctx = { env: c.env, db: c.var.db, operatorId: c.var.operator.id };
    return c.json(await runOpsAction(ctx, name, args, confirm));
  });
