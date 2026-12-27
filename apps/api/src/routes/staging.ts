import { AppError } from "@relayrunner/errors";
import { Hono } from "hono";
import type { AppEnv } from "../app.ts";
import { log } from "../log.ts";
import { requireAccess } from "../middleware/admin.ts";

/**
 * Signs a coding agent in to staging without GitHub (docs/staging.md). Only on staging, where
 * STAGING_AGENT_ORG is set, and only for a Cloudflare Access service token: people sign in as
 * themselves.
 */
export const stagingRoutes = new Hono<AppEnv>()
  .use("*", async (c, next) => {
    if (!c.env.STAGING_AGENT_ORG) throw new AppError("NOT_FOUND");
    await next();
  })
  .post("/sign-in", requireAccess, async (c) => {
    const identity = c.var.accessIdentity;
    if (identity.kind !== "service") throw new AppError("FORBIDDEN");
    const response = await c.var.auth.api.signInStagingAgent({
      headers: c.req.raw.headers,
      asResponse: true,
    });
    log.info("staging.agent_sign_in", "an agent signed in to staging", {
      accessId: identity.clientId,
      status: response.status,
    });
    return response;
  });
