/**
 * Routes for the operator MCP server (apps/ops), which reaches them over a service binding with the
 * JWT Cloudflare Access gave it. requireOpsOperator checks that JWT and the operator role on every
 * call (middleware/ops.ts). All reads for now (operator/ops-lookups.ts).
 */
import { AppError } from "@relayrunner/errors";
import { Hono } from "hono";
import { z } from "zod";
import type { AppEnv } from "../app.ts";
import { createDb } from "../db/index.ts";
import { requireOpsOperator } from "../middleware/ops.ts";
import { ROUTING_RANGES, type RoutingRange, routingHealth } from "../operator/admin-routing.ts";
import { parseGithubIds } from "../operator/operator-pings.ts";
import {
  digestFor,
  findUsers,
  findWorkspaces,
  installHealth,
  jobTrace,
  opsStatus,
} from "../operator/ops-lookups.ts";

const Search = z.object({ q: z.string().trim().min(2).max(200) });
const Trace = z
  .object({ job: z.coerce.number().int().positive(), run: z.coerce.number().int().positive() })
  .partial()
  .refine((query) => (query.job === undefined) !== (query.run === undefined));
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
  .get("/status", async (c) => c.json(await opsStatus(c.env, createDb(c.env.DB))))
  .get("/workspaces", async (c) => {
    const { q } = parse(Search, c.req.query());
    return c.json(await findWorkspaces(createDb(c.env.DB), q));
  })
  .get("/users", async (c) => {
    const { q } = parse(Search, c.req.query());
    return c.json(await findUsers(createDb(c.env.DB), q));
  })
  .get("/integrations", async (c) => c.json(await installHealth(createDb(c.env.DB))))
  .get("/routing", async (c) => {
    const range = (c.req.query("range") ?? "24h") as RoutingRange;
    if (!Object.hasOwn(ROUTING_RANGES, range)) throw new AppError("INVALID_REQUEST");
    return c.json(
      await routingHealth(createDb(c.env.DB), range, {
        ignoredGithubIds: parseGithubIds(c.env.OPERATOR_PINGS_IGNORE_GITHUB_IDS),
      }),
    );
  })
  .get("/trace", async (c) => {
    const { job, run } = parse(Trace, c.req.query());
    return c.json(await jobTrace(createDb(c.env.DB), { jobId: job, runId: run }));
  })
  .get("/digest", async (c) => {
    const query = parse(Digest, c.req.query());
    return c.json(await digestFor(c.env, createDb(c.env.DB), query));
  });
