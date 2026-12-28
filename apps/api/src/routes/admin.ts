/**
 * Operator admin over D1: every user and workspace, and who is an operator. Needs Cloudflare Access
 * (app.ts) and an operator session. Grant the first operator with SQL
 * (docs/cloudflare-access.md); after that, operators grant each other here. The deletes are for
 * repeating new-user signup and onboarding tests (src/operator/admin-delete.ts).
 */
import { count, desc, eq } from "drizzle-orm";
import { Hono } from "hono";
import { z } from "zod";
import { machineMilestones, routedJobs } from "../operator/admin-adoption.ts";
import { routingReport } from "../operator/admin-routing.ts";
import {
  JobsQuery as WorkspaceJobsQuery,
  workspaceDetail,
  workspaceJobs as workspaceJobsOverTime,
  workspaceRateLimit,
} from "../operator/admin-workspace.ts";
import { deleteUser, deleteWorkspaces } from "../operator/admin-delete.ts";
import { adminBalance } from "../operator/grant-credit.ts";
import { runOpsAction } from "../operator/ops-actions.ts";
import type { AppEnv } from "../app.ts";
import { createDb, createReplicaDb, type Db, schema } from "../db/index.ts";
import { internalWorkspaceIds } from "../operator/internal-workspaces.ts";
import { JOB_COUNT_RANGES, jobCountReport } from "../ingest/job-counts.ts";
import { requireOperator, who } from "../middleware/admin.ts";
import { requireUser } from "../middleware/session.ts";
import { adminAiRoutes } from "./admin-ai.ts";
import { adminPriceRoutes } from "./admin-prices.ts";
import { adminProviderRoutes } from "../providers/routes/admin-providers.ts";
import { adminProviderAccountRoutes } from "../providers/routes/provider-account.ts";
import { adminStripeRoutes } from "./admin-stripe.ts";
import { USER_ROLES } from "../auth/roles.ts";
import { setUserRole } from "../operator/user-role.ts";
import { AppError } from "@relayrunner/errors";
import { log } from "../log.ts";
import { planUsage } from "../usage-meter.ts";
import { overviewResponse } from "./overview.ts";
import { signalsResponse } from "./signals.ts";

const RoleBody = z.object({ role: z.enum(USER_ROLES).nullable() });
const DeleteBody = z.object({ uninstallGitHubApp: z.boolean().default(false) });
// A grant from the workspace page: previewed first, then applied with the preview's token, through
// the same grant_credit action as the ops MCP server, so both land in the ops audit log.
const GrantBody = z.object({
  amountUsd: z.number(),
  reason: z.string(),
  confirm: z.string().optional(),
});
const RoutedQuery = WorkspaceJobsQuery.pick({ range: true });
const JobsQuery = z.object({
  days: z.coerce
    .number()
    .int()
    .refine((days) => (JOB_COUNT_RANGES as readonly number[]).includes(days))
    .default(7),
  // "1" counts our own workspaces too.
  internal: z.enum(["0", "1"]).default("0"),
});

async function workspaceRow(db: Db, id: string) {
  const [workspace] = await db
    .select()
    .from(schema.workspace)
    .where(eq(schema.workspace.id, id))
    .limit(1);
  if (!workspace) throw new AppError("NOT_FOUND");
  return workspace;
}

async function deleteOptions(request: Request) {
  // A body is optional; without one nothing is uninstalled.
  const text = await request.text();
  return DeleteBody.safeParse(text ? JSON.parse(text) : {});
}

export const adminRoutes = new Hono<AppEnv>()
  .use("*", requireUser, requireOperator)
  .route("/ai", adminAiRoutes)
  .route("/prices", adminPriceRoutes)
  .route("/providers", adminProviderRoutes)
  // The provider console for any provider (provider-account.ts).
  .route("/provider-account/:provider", adminProviderAccountRoutes)
  .route("/stripe", adminStripeRoutes)
  // Reports over every workspace's jobs read with createReplicaDb, so they can stay off the primary
  // that webhooks use. Lists an operator changes from the same page stay on the primary.
  // Routing health across workspaces (src/operator/admin-routing.ts), over the last 24 hours or 7 days.
  .get("/routing", async (c) =>
    c.json(await routingReport(c.env, createReplicaDb(c.env.DB), c.req.query("range"))),
  )
  .get("/users", async (c) => {
    const db = createDb(c.env.DB);
    const users = await db
      .select({
        id: schema.user.id,
        name: schema.user.name,
        email: schema.user.email,
        image: schema.user.image,
        role: schema.user.role,
        createdAt: schema.user.createdAt,
        legalAgreedAt: schema.user.legalAgreedAt,
        workspaces: count(schema.workspaceMember.id),
      })
      .from(schema.user)
      .leftJoin(schema.workspaceMember, eq(schema.workspaceMember.userId, schema.user.id))
      .groupBy(schema.user.id)
      .orderBy(desc(schema.user.createdAt));
    return c.json({ users });
  })
  .patch("/users/:id", async (c) => {
    const parsed = RoleBody.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) throw new AppError("INVALID_REQUEST");
    const updated = await setUserRole(
      createDb(c.env.DB),
      { userId: c.var.user!.id, accessId: who(c.var.accessIdentity) },
      c.req.param("id"),
      parsed.data.role,
    );
    return c.json({ user: updated });
  })
  .delete("/users/:id", async (c) => {
    const options = await deleteOptions(c.req.raw).catch(() => null);
    if (!options?.success) throw new AppError("INVALID_REQUEST");
    const id = c.req.param("id");
    if (id === c.var.user!.id) throw new AppError("CANNOT_DELETE_SELF");
    const result = await deleteUser(c.env, createDb(c.env.DB), id, options.data);
    if (!result.ok) {
      if (result.error === "not_found") throw new AppError("NOT_FOUND");
      throw new AppError("USER_HAS_SHARED_WORKSPACES", {
        details: { workspaces: result.workspaces },
      });
    }
    log.info("admin.user_deleted", "user deleted", {
      byUserId: c.var.user!.id,
      accessId: who(c.var.accessIdentity),
      userId: id,
      workspaces: result.workspaces,
    });
    return c.json({ workspaces: result.workspaces });
  })
  .delete("/workspaces/:id", async (c) => {
    const options = await deleteOptions(c.req.raw).catch(() => null);
    if (!options?.success) throw new AppError("INVALID_REQUEST");
    const id = c.req.param("id");
    const [deleted] = await deleteWorkspaces(c.env, createDb(c.env.DB), [id], options.data);
    if (!deleted) throw new AppError("NOT_FOUND");
    log.info("admin.workspace_deleted", "workspace deleted", {
      byUserId: c.var.user!.id,
      accessId: who(c.var.accessIdentity),
      workspace: deleted,
    });
    return c.json({ workspace: deleted });
  })
  // Each workspace's relay jobs in a range, for Admin › Workspaces' Routed columns. Read apart from
  // the list so changing the range only re-runs this count. Before /workspaces/:id, which would
  // otherwise take "routed" as an id.
  .get("/workspaces/routed", async (c) => {
    const query = RoutedQuery.safeParse(c.req.query());
    if (!query.success) throw new AppError("INVALID_REQUEST");
    const range = query.data.range;
    return c.json({ range, workspaces: await routedJobs(createReplicaDb(c.env.DB), range) });
  })
  // One workspace (src/operator/admin-workspace.ts): members and machines, then its jobs chart and
  // GitHub rate limit, each read on its own so a slow one doesn't hold up the page.
  .get("/workspaces/:id", async (c) => {
    const detail = await workspaceDetail(c.env, createDb(c.env.DB), c.req.param("id"));
    if (!detail) throw new AppError("NOT_FOUND");
    return c.json(detail);
  })
  .get("/workspaces/:id/jobs", async (c) => {
    const query = WorkspaceJobsQuery.safeParse(c.req.query());
    if (!query.success) throw new AppError("INVALID_REQUEST");
    return c.json(
      await workspaceJobsOverTime(createReplicaDb(c.env.DB), c.req.param("id"), query.data),
    );
  })
  // Its Overview report and signals, the same ones its members get, so an operator helping with a
  // support question can open the workspace's Overview from the picker on that page.
  .get("/workspaces/:id/overview", async (c) =>
    overviewResponse(c, await workspaceRow(c.var.db, c.req.param("id"))),
  )
  .get("/workspaces/:id/signals", async (c) =>
    signalsResponse(c, await workspaceRow(c.var.db, c.req.param("id"))),
  )
  // Its plan, limits and this month's usage, as the workspace's own Settings › Plan shows them.
  .get("/workspaces/:id/plan", async (c) => {
    const db = createDb(c.env.DB);
    const [workspace] = await db
      .select({ id: schema.workspace.id, installationId: schema.workspace.installationId })
      .from(schema.workspace)
      .where(eq(schema.workspace.id, c.req.param("id")))
      .limit(1);
    if (!workspace) throw new AppError("NOT_FOUND");
    return c.json(await planUsage(c.env, db, workspace));
  })
  // Its balance and latest credits, and an operator's grant of balance credit.
  .get("/workspaces/:id/balance", async (c) =>
    c.json(await adminBalance(createDb(c.env.DB), c.req.param("id"))),
  )
  .post("/workspaces/:id/credits", async (c) => {
    const body = GrantBody.safeParse(await c.req.json().catch(() => null));
    if (!body.success) throw new AppError("INVALID_REQUEST");
    const { confirm, ...grant } = body.data;
    const ctx = { env: c.env, db: createDb(c.env.DB), operatorId: c.var.user!.id };
    const args = { workspaceId: c.req.param("id"), ...grant };
    return c.json(await runOpsAction(ctx, "grant_credit", args, confirm));
  })
  .get("/workspaces/:id/rate-limit", async (c) => {
    const id = c.req.param("id");
    const [workspace] = await createDb(c.env.DB)
      .select({ installationId: schema.workspace.installationId })
      .from(schema.workspace)
      .where(eq(schema.workspace.id, id))
      .limit(1);
    if (!workspace) throw new AppError("NOT_FOUND");
    try {
      return c.json(await workspaceRateLimit(c.env, id, workspace.installationId));
    } catch (error) {
      if (error instanceof AppError) throw error;
      log.error("github.rate_limit_read_failed", "github rate limit read failed", {
        workspaceId: id,
        error,
      });
      throw new AppError("GITHUB_UNAVAILABLE");
    }
  })
  .get("/jobs", async (c) => {
    const query = JobsQuery.safeParse(c.req.query());
    if (!query.success) throw new AppError("INVALID_REQUEST");
    const { days, internal } = query.data;
    const db = createReplicaDb(c.env.DB);
    const [installations, ours] = await Promise.all([
      db
        .select({
          installationId: schema.githubInstallation.id,
          accountLogin: schema.githubInstallation.accountLogin,
          workspaceId: schema.workspace.id,
          name: schema.workspace.name,
          logo: schema.workspace.logo,
        })
        .from(schema.githubInstallation)
        .leftJoin(
          schema.workspace,
          eq(schema.workspace.installationId, schema.githubInstallation.id),
        ),
      internalWorkspaceIds(db),
    ]);
    const byId = new Map(
      installations.map((row) => [
        row.installationId,
        { ...row, internal: row.workspaceId !== null && ours.has(row.workspaceId) },
      ]),
    );
    const ourInstallations = [...byId.values()].filter((row) => row.internal);
    const report = await jobCountReport(db, {
      days,
      exclude: internal === "1" ? [] : ourInstallations.map((row) => row.installationId),
    });
    return c.json({
      ...report,
      days,
      internalWorkspaces: ourInstallations.length,
      installations: report.installations.map((counts) => {
        // Always found: job_count rows go with their installation.
        const { accountLogin, workspaceId, name, logo, internal } = byId.get(
          counts.installationId,
        )!;
        return { ...counts, accountLogin, workspaceId, name: name ?? accountLogin, logo, internal };
      }),
    });
  })
  .get("/workspaces", async (c) => {
    const db = createDb(c.env.DB);
    const [workspaces, members, installations, milestones, internal] = await Promise.all([
      db.select().from(schema.workspace).orderBy(desc(schema.workspace.createdAt)),
      db
        .select({
          workspaceId: schema.workspaceMember.workspaceId,
          userId: schema.user.id,
          name: schema.user.name,
          email: schema.user.email,
          role: schema.workspaceMember.role,
          signedUpAt: schema.user.createdAt,
        })
        .from(schema.workspaceMember)
        .innerJoin(schema.user, eq(schema.user.id, schema.workspaceMember.userId)),
      db
        .select({
          workspaceId: schema.workspace.id,
          accountLogin: schema.githubInstallation.accountLogin,
          installedAt: schema.githubInstallation.createdAt,
        })
        .from(schema.githubInstallation)
        .innerJoin(
          schema.workspace,
          eq(schema.workspace.installationId, schema.githubInstallation.id),
        ),
      machineMilestones(db),
      internalWorkspaceIds(db),
    ]);
    const membersOf = Map.groupBy(members, (member) => member.workspaceId);
    const accountsOf = Map.groupBy(installations, (installation) => installation.workspaceId);
    const earliest = (dates: Date[]) =>
      dates.length ? new Date(Math.min(...dates.map((d) => d.getTime()))).toISOString() : null;
    return c.json({
      workspaces: workspaces.map((workspace) => {
        const workspaceMembers = membersOf.get(workspace.id) ?? [];
        const accounts = accountsOf.get(workspace.id) ?? [];
        return {
          id: workspace.id,
          name: workspace.name,
          slug: workspace.slug,
          logo: workspace.logo,
          createdAt: workspace.createdAt,
          members: workspaceMembers.map(({ workspaceId, userId, name, email, role }) => ({
            workspaceId,
            userId,
            name,
            email,
            role,
          })),
          githubAccounts: accounts.map((i) => i.accountLogin),
          internal: internal.has(workspace.id),
          setup: {
            signedUpAt: earliest(workspaceMembers.map((m) => m.signedUpAt)),
            installedAt: earliest(accounts.map((i) => i.installedAt)),
            machineAt: milestones.machineAt.get(workspace.id) ?? null,
            firstMachineJobAt: milestones.firstMachineJobAt.get(workspace.id) ?? null,
          },
        };
      }),
    });
  });
