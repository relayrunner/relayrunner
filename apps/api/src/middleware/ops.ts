import { gateAdmin } from "@relayrunner/access";
import { AppError } from "@relayrunner/errors";
import { sql } from "drizzle-orm";
import { createMiddleware } from "hono/factory";
import type { AppEnv } from "../app.ts";
import { isOperator } from "../auth/roles.ts";
import { createDb, schema } from "../db/index.ts";
import { annotate } from "../tracing.ts";

/**
 * The operator MCP server's routes (routes/ops.ts). apps/ops forwards the JWT that Cloudflare
 * Access put on its request; this checks it again against the ops app's own AUD, requires a person
 * (never a service token), and requires that person's RelayRunner account, found by the JWT's email,
 * to be an operator. It runs on every call, so revoking operator on /admin/users takes effect at
 * once. Sets c.var.accessIdentity.
 */
export const requireOpsOperator = createMiddleware<AppEnv>(async (c, next) => {
  const gate = await gateAdmin(c.req.raw, {
    ACCESS_TEAM_DOMAIN: c.env.ACCESS_TEAM_DOMAIN,
    ACCESS_AUD: c.env.OPS_ACCESS_AUD,
  });
  if ("response" in gate) return gate.response;
  const identity = gate.identity;
  if (identity.kind !== "user") {
    throw new AppError("FORBIDDEN", { message: "Sign in to Cloudflare Access as a person." });
  }
  const [user] = await createDb(c.env.DB)
    .select({ id: schema.user.id, role: schema.user.role })
    .from(schema.user)
    .where(sql`lower(${schema.user.email}) = ${identity.email.toLowerCase()}`)
    .limit(1);
  if (!isOperator(user)) throw new AppError("FORBIDDEN");
  annotate({ "user.id": user!.id });
  c.set("accessIdentity", identity);
  await next();
});
