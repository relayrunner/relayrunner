import { and, eq } from "drizzle-orm";
import type { Context } from "hono";
import { createMiddleware } from "hono/factory";
import type { AppEnv } from "../app.ts";
import { AGENT_WORKSPACE_HEADER, agentWorkspaceId } from "../auth/agent-auth.ts";
import { createDb, schema, type Db } from "../db/index.ts";
import { recheckMemberships } from "../github/memberships.ts";
import { AppError } from "@relayrunner/errors";
import { annotate } from "../tracing.ts";

// Resolves the session's active workspace and the signed-in user's membership in it. Gateway
// routes that act on a workspace (installations, machines, repos) go behind this. Run it after
// requireUser.
// An agent token (agent-auth.ts) reads the granted workspace it asked for instead of an active one,
// and changes it only where it's allowed changes.
export const requireWorkspace = createMiddleware<AppEnv>(async (c, next) => {
  const { agent } = c.var;
  const workspaceId = agent
    ? agentWorkspaceId(agent, c.req.header(AGENT_WORKSPACE_HEADER), c.req.method)
    : c.var.session?.activeOrganizationId;
  if (!workspaceId) {
    throw new AppError(agent ? "WORKSPACE_REQUIRED" : "NO_ACTIVE_WORKSPACE");
  }
  annotate({ "relayrunner.workspace_id": workspaceId });

  const userId = c.var.user!.id;
  let row = await membership(c.var.db, workspaceId, userId);
  const recheck = await requireCurrentMemberships(c, userId, row?.syncedAt);
  // A sync can remove this membership or add one that was missing.
  if (recheck !== "fresh") row = await membership(c.var.db, workspaceId, userId);
  // A workspace an install made a moment ago may not be on a replica yet, so a miss asks the primary.
  row ??= await membership(createDb(c.env.DB), workspaceId, userId);
  // A stale active id (workspace deleted, or membership removed) reads as no workspace.
  if (!row) throw new AppError("NO_ACTIVE_WORKSPACE");

  c.set("workspace", row.workspace);
  c.set("role", row.role);
  await next();
});

/** The workspace and the user's role in it, or null when they aren't a member (or it's gone). */
export async function membership(db: Db, workspaceId: string, userId: string) {
  const [row] = await db
    .select({
      workspace: schema.workspace,
      role: schema.workspaceMember.role,
      syncedAt: schema.user.installationsSyncedAt,
    })
    .from(schema.workspaceMember)
    .innerJoin(schema.user, eq(schema.user.id, schema.workspaceMember.userId))
    .innerJoin(schema.workspace, eq(schema.workspace.id, schema.workspaceMember.workspaceId))
    .where(
      and(
        eq(schema.workspaceMember.workspaceId, workspaceId),
        eq(schema.workspaceMember.userId, userId),
      ),
    )
    .limit(1);
  return row ?? null;
}

/**
 * Has GitHub confirm the user's memberships first once they're over an hour old, so access lost
 * on GitHub ends here too (src/github/memberships.ts). When GitHub can't vouch for them any more
 * (its token was revoked or lapsed), the session ends and they sign in again, which syncs. When
 * GitHub couldn't be read for too long, the request is refused but the session stays, so it works
 * again once GitHub answers.
 */
export async function requireCurrentMemberships(
  c: Context<AppEnv>,
  userId: string,
  syncedAt?: Date | null,
) {
  const recheck = await recheckMemberships(c.env, c.var.auth, c.var.db, userId, syncedAt);
  if (recheck === "rate_limited") throw new AppError("GITHUB_RATE_LIMITED");
  if (recheck === "unavailable") throw new AppError("GITHUB_UNAVAILABLE");
  if (recheck !== "unverified") return recheck;
  if (c.var.session) {
    // Sign out, clearing the cookies too, so the dashboard goes straight to its sign-in page.
    const response = await c.var.auth.api
      .signOut({ headers: c.req.raw.headers, asResponse: true })
      .catch(() => null);
    for (const cookie of response?.headers.getSetCookie() ?? [])
      c.header("set-cookie", cookie, { append: true });
  }
  throw new AppError("GITHUB_ACCESS_UNVERIFIED");
}
