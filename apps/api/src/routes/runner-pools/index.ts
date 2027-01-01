import { AppError } from "@relayrunner/errors";
import { and, eq, sql } from "drizzle-orm";
import { Hono } from "hono";
import { createMiddleware } from "hono/factory";
import { z } from "zod";
import type { AppEnv } from "../../app.ts";
import { requireManager } from "../../auth/roles.ts";
import { createDb, isMissingTable, schema } from "../../db/index.ts";
import { requireUser } from "../../middleware/session.ts";
import { requireWorkspace } from "../../middleware/workspace.ts";
import { poolLabel } from "../../runner-pools/label.ts";
import { activeHoldCount } from "../../runner-pools/reservations.ts";
import { presentLinkedPool, presentPool } from "../../runner-pools/store.ts";
import { newPoolToken } from "../../runner-pools/token.ts";

const CreatePool = z.strictObject({
  name: z.string().trim().min(1).max(64),
  slots: z.int().positive().max(2_147_483_647),
  coordination: z.literal("link").optional(),
  routing: z
    .strictObject({ repositoryId: z.int().positive(), runnerGroupId: z.int().positive() })
    .optional(),
});

const pool = schema.runnerPool;
const inWorkspace = (workspaceId: string, id: string) =>
  and(eq(pool.workspaceId, workspaceId), eq(pool.id, id));

function poolError(error: unknown): never {
  if (isMissingTable(error)) throw new AppError("RUNNER_POOLS_UNAVAILABLE");
  throw error;
}

const managementSession = createMiddleware<AppEnv>(async (c, next) => {
  if (c.var.agent) throw new AppError("AGENT_NOT_ALLOWED");
  if (c.req.method !== "GET" && c.req.method !== "HEAD" && c.req.header("cookie")) {
    const origin = c.req.header("origin");
    if (origin !== new URL(c.req.url).origin && origin !== new URL(c.env.BETTER_AUTH_URL).origin)
      throw new AppError("FORBIDDEN");
  }
  // Check membership and read connector updates on the primary before managing credentials.
  c.set("db", createDb(c.env.DB));
  c.header("Cache-Control", "no-store");
  await next();
});

const manage = [requireUser, managementSession, requireWorkspace, requireManager] as const;

export const runnerPoolRoutes = new Hono<AppEnv>()
  .post("/", ...manage, async (c) => {
    const parsed = CreatePool.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) throw new AppError("INVALID_REQUEST");
    const { name, slots, routing, coordination } = parsed.data;
    const id = crypto.randomUUID();
    const linkGeneration = coordination === "link" ? crypto.randomUUID() : null;
    const { token, tokenHash } = await newPoolToken();
    await c.var.db
      .insert(pool)
      .values({
        id,
        workspaceId: c.var.workspace.id,
        name,
        slots,
        tokenHash,
        linkGeneration,
        ...routing,
      })
      .catch(poolError);
    return c.json(
      {
        id,
        name,
        slots,
        token,
        ...(coordination && { coordination }),
        ...(routing && { routing: { ...routing, label: poolLabel(id) } }),
      },
      201,
    );
  })
  .get("/", ...manage, async (c) => {
    const now = Date.now();
    const rows = await c.var.db
      .select({ pool, held: activeHoldCount(now) })
      .from(pool)
      .where(eq(pool.workspaceId, c.var.workspace.id))
      .orderBy(pool.name, pool.id)
      .catch(poolError);
    const pools = await Promise.all(
      rows.map(async ({ pool: row, held }) => {
        if (row.linkGeneration === null) return presentPool(row, now, held);
        const snapshot = await c.env.RUNNER_POOL_LINK.getByName(row.id).status(row.linkGeneration);
        return presentLinkedPool(row, Date.now(), snapshot);
      }),
    );
    return c.json({ pools });
  })
  .post("/:id/token", ...manage, async (c) => {
    const { token, tokenHash } = await newPoolToken();
    const [updated] = await c.var.db
      .update(pool)
      .set({
        tokenHash,
        linkGeneration: sql`case when ${pool.linkGeneration} is not null then ${crypto.randomUUID()} end`,
        observedAt: null,
        sampledAt: null,
        status: null,
        reportedSlots: null,
        assigned: null,
        running: null,
      })
      .where(inWorkspace(c.var.workspace.id, c.req.param("id")))
      .returning({ id: pool.id })
      .catch(poolError);
    if (!updated) throw new AppError("NOT_FOUND");
    return c.json({ token });
  })
  .delete("/:id", ...manage, async (c) => {
    const [deleted] = await c.var.db
      .delete(pool)
      .where(inWorkspace(c.var.workspace.id, c.req.param("id")))
      .returning({ id: pool.id, linkGeneration: pool.linkGeneration })
      .catch(poolError);
    if (!deleted) throw new AppError("NOT_FOUND");
    if (deleted.linkGeneration !== null) await c.env.RUNNER_POOL_LINK.getByName(deleted.id).purge();
    return c.body(null, 204);
  });
