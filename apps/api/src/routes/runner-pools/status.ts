import { AppError } from "@relayrunner/errors";
import { eq } from "drizzle-orm";
import { Hono } from "hono";
import type { AppEnv } from "../../app.ts";
import { createDb, isMissingTable, schema } from "../../db/index.ts";
import { parsePoolStatus } from "../../runner-pools/status.ts";
import { savePoolStatus } from "../../runner-pools/store.ts";
import { poolTokenHash } from "../../runner-pools/token.ts";

export const runnerPoolStatusRoutes = new Hono<AppEnv>()
  .put("/:id/status", async (c) => {
    const hash = await poolTokenHash(c.req.raw.headers);
    const db = createDb(c.env.DB);
    const pool = schema.runnerPool;
    try {
      const [registered] = await db
        .select({ id: pool.id, linkGeneration: pool.linkGeneration })
        .from(pool)
        .where(eq(pool.tokenHash, hash))
        .limit(1);
      if (!registered) throw new AppError("INVALID_TOKEN");
      if (registered.id !== c.req.param("id")) throw new AppError("NOT_FOUND");
      // Only an authenticated connector can spend this pool's write allowance.
      const limit = await c.env.AUTH_LIMITER?.limit({ key: `runner-pool:${registered.id}` });
      if (limit && !limit.success) throw new AppError("RATE_LIMITED", { retryAfter: 60 });
      const report = await parsePoolStatus(c.req.raw, Date.now());
      if (registered.linkGeneration === null) {
        await savePoolStatus(db, registered.id, hash, report);
      } else {
        const link = c.env.RUNNER_POOL_LINK.getByName(registered.id);
        const result = await link.report(registered.id, registered.linkGeneration, report);
        if (result === "conflict") throw new AppError("RUNNER_POOL_STATUS_CONFLICT");
        if (result === "revoked") throw new AppError("INVALID_TOKEN");
        if (result === "invalid") throw new AppError("INVALID_REQUEST");
      }
      return c.body(null, 204);
    } catch (error) {
      if (isMissingTable(error)) throw new AppError("RUNNER_POOLS_UNAVAILABLE");
      throw error;
    }
  })
  .all("/:id/status", (c) => {
    c.header("Allow", "PUT");
    throw new AppError("METHOD_NOT_ALLOWED");
  });
