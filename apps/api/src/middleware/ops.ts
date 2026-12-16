import { AppError } from "@relayrunner/errors";
import { createMiddleware } from "hono/factory";
import type { AppEnv } from "../app.ts";
import {
  agentBearer,
  isOperatorId,
  opsResourceUrls,
  verifyAgentToken,
} from "../auth/agent-auth.ts";
import { createAuth } from "../auth/auth.ts";
import { createDb } from "../db/index.ts";
import { annotate } from "../tracing.ts";
import { waitUntil } from "./session.ts";

/**
 * The operator MCP server's routes (routes/ops.ts). apps/ops forwards the caller's OAuth access
 * token, which must be one Better Auth issued for OPS_MCP_URL (on either host): tokens for the
 * public MCP server (and dashboard sessions) don't open these routes. Its user must be an operator, read from D1 on
 * every call, so revoking operator on /admin/users takes effect at once. Sets c.var.db, c.var.auth and c.var.operator.
 */
export const requireOpsOperator = createMiddleware<AppEnv>(async (c, next) => {
  const audience = opsResourceUrls(c.env);
  if (audience.length === 0) throw new AppError("NOT_FOUND");
  const token = agentBearer(c.req.raw.headers);
  if (!token) throw new AppError("UNAUTHENTICATED");
  const auth = createAuth(c.env, waitUntil(c), new URL(c.req.url).hostname);
  const claims = await verifyAgentToken(c.env, auth, token, audience);
  if (!claims) throw new AppError("INVALID_TOKEN");
  const db = createDb(c.env.DB);
  if (!(await isOperatorId(db, claims.sub!))) throw new AppError("FORBIDDEN");
  annotate({ "user.id": claims.sub });
  c.set("db", db);
  c.set("auth", auth);
  c.set("operator", { id: claims.sub! });
  await next();
});
