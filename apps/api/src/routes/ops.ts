/**
 * Routes for the operator MCP server (apps/ops), which calls them over a service binding with the
 * operator's OAuth access token. requireOpsOperator checks the token and the operator role on every
 * call (middleware/ops.ts). All reads for now (operator/ops-lookups.ts).
 */
import { AppError } from "@relayrunner/errors";
import { Hono } from "hono";
import { z } from "zod";
import type { AppEnv } from "../app.ts";
import { requireOpsOperator } from "../middleware/ops.ts";
import { routingReport } from "../operator/admin-routing.ts";
import {
  digestFor,
  findUsers,
  findWorkspaces,
  installHealth,
  jobTrace,
  opsStatus,
} from "../operator/ops-lookups.ts";

const Search = z.object({ q: z.string().trim().min(2).max(200) });
const Trace = z.object({
  job: z.coerce.number().int().positive().optional(),
  run: z.coerce.number().int().positive().optional(),
});
const Digest = z.object({
  kind: z.enum(["daily", "weekly"]).default("daily"),
  day: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .optional(),
});

function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new AppError("INVALID_REQUEST");
  return parsed.data;
}

export const opsRoutes = new Hono<AppEnv>()
  .use("*", requireOpsOperator)
  // Who is calling: apps/ops checks this first, and rate-limits by it.
  .get("/me", (c) => c.json({ userId: c.var.operator.id }))
  .get("/status", async (c) => c.json(await opsStatus(c.env, c.var.db)))
  .get("/workspaces", async (c) =>
    c.json(await findWorkspaces(c.var.db, parse(Search, c.req.query()).q)),
  )
  .get("/users", async (c) => c.json(await findUsers(c.var.db, parse(Search, c.req.query()).q)))
  .get("/integrations", async (c) => c.json(await installHealth(c.var.db)))
  .get("/routing", async (c) => c.json(await routingReport(c.env, c.var.db, c.req.query("range"))))
  .get("/trace", async (c) => {
    const { job, run } = parse(Trace, c.req.query());
    if ((job === undefined) === (run === undefined)) {
      throw new AppError("INVALID_REQUEST", { message: "Pass a job id or a run id, not both." });
    }
    return c.json(await jobTrace(c.var.db, { jobId: job, runId: run }));
  })
  .get("/digest", async (c) =>
    c.json(await digestFor(c.env, c.var.db, parse(Digest, c.req.query()))),
  );
