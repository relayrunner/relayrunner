import { and, eq } from "drizzle-orm";
import { type Context, Hono } from "hono";
import { createMiddleware } from "hono/factory";
import { AppError } from "@relayrunner/errors";
import {
  RUNNER_KEYS,
  type RunnerStep,
  stepText,
  withProviderAfterGitHub,
} from "@relayrunner/runner-order";
import { canManage, requireManager } from "../../auth/roles.ts";
import { schema } from "../../db/index.ts";
import type { MachineEnv } from "../../middleware/machine.ts";
import { chooseWorkspace } from "../../providers/connections/provider-connections.ts";
import { recordEvent } from "../../ingest/activity-log.ts";
import {
  presentRunnerOrder,
  resolveRunnerOrder,
  saveRepoRunnerOrder,
} from "../../routing/runner-orders.ts";
import { evaluationHandlers } from "../evaluations.ts";

// `relayrunner eval`: the dashboard's evaluation routes (routes/evaluations.ts), called with the
// machine's token as the machine's owner. The token lives on the owner's computer, so it acts as
// them, as `relayrunner blacksmith connect` does, with their role in the workspace: any member
// looks, owners and admins start and stop.
//
// `?workspace=` (an id, slug or name) names the workspace. Without it, `?owner=` (the GitHub
// account of the repo the CLI runs in) picks the workspace installed there, else the owner's only
// one. Any of the owner's workspaces works, not only the ones the machine takes jobs in.

/** Sets c.var.user, c.var.workspace and c.var.role for the machine's owner. */
const asOwner = createMiddleware<MachineEnv>(async (c, next) => {
  const { machine, machineDb: db } = c.var;
  if (!machine.userId) throw new AppError("MACHINE_NOT_OWNED");
  const [user] = await db.select().from(schema.user).where(eq(schema.user.id, machine.userId));
  if (!user) throw new AppError("MACHINE_NOT_OWNED");
  const rows = await db
    .select({
      workspace: schema.workspace,
      role: schema.workspaceMember.role,
      accountLogin: schema.githubInstallation.accountLogin,
    })
    .from(schema.workspaceMember)
    .innerJoin(schema.workspace, eq(schema.workspace.id, schema.workspaceMember.workspaceId))
    .leftJoin(
      schema.githubInstallation,
      eq(schema.githubInstallation.id, schema.workspace.installationId),
    )
    .where(eq(schema.workspaceMember.userId, machine.userId))
    .orderBy(schema.workspaceMember.createdAt, schema.workspace.id);
  const choices = rows.map((row) => ({
    id: row.workspace.id,
    name: row.workspace.name,
    slug: row.workspace.slug,
    accountLogin: row.accountLogin,
  }));
  const wanted = c.req.query("workspace") || undefined;
  const chosen =
    chooseWorkspace(choices, c.req.query("owner") || undefined, wanted) ??
    (!wanted && choices.length === 1 ? choices[0]! : null);
  const row = chosen && rows.find((r) => r.workspace.id === chosen.id);
  if (!row)
    throw new AppError(wanted ? "NOT_FOUND" : "EVALUATION_WORKSPACE_UNCLEAR", {
      details: { workspaces: choices.map(({ id, name, slug }) => ({ id, name, slug })) },
    });
  c.set("user", user);
  c.set("workspace", row.workspace);
  c.set("role", row.role);
  await next();
});

/**
 * What adding an evaluation's provider to the Router would change: the order its repo walks now and
 * with the provider after GitHub's free minutes (withProviderAfterGitHub), null when it's in already.
 */
async function routerChange(c: Context<MachineEnv>, id: string) {
  const { db, workspace } = c.var;
  const [evaluation] = await db
    .select({
      provider: schema.evaluation.provider,
      repositoryId: schema.evaluation.repositoryId,
      repository: schema.evaluation.repositoryFullName,
    })
    .from(schema.evaluation)
    .where(and(eq(schema.evaluation.id, id), eq(schema.evaluation.workspaceId, workspace.id)))
    .limit(1);
  if (!evaluation) throw new AppError("NOT_FOUND");
  const resolved = await resolveRunnerOrder(db, workspace.id, evaluation.repositoryId);
  const presented = await presentRunnerOrder(resolved);
  const provider = RUNNER_KEYS.find((key) => key === evaluation.provider);
  const next = provider ? withProviderAfterGitHub(resolved.order, provider) : null;
  return { evaluation, provider, presented, next };
}

const describe = (steps: RunnerStep[]) => steps.map(stepText);

export const machineEvaluationRoutes = new Hono<MachineEnv>()
  .use("*", asOwner)
  // After a benchmark, `relayrunner benchmark` offers to send jobs to the provider once GitHub's
  // free minutes run out: this answers what that changes in the order the evaluated repo walks.
  .get("/:id/router", async (c) => {
    const { provider, presented, next } = await routerChange(c, c.req.param("id"));
    return c.json({
      provider: provider ?? null,
      scope: presented.scope,
      version: presented.version,
      steps: describe(presented.order.steps),
      next: next && describe(next.steps),
      canChange: canManage(c.var.role),
    });
  })
  // Saves it, if the order is still at `version`. Owners and admins, as for the workspace's order on
  // the Router page; a repo's own order stays the repo's.
  .post("/:id/router", requireManager, async (c) => {
    const body = (await c.req.json().catch(() => null)) as { version?: unknown } | null;
    const { evaluation, provider, presented, next } = await routerChange(c, c.req.param("id"));
    if (typeof body?.version === "string" && body.version !== presented.version) {
      throw new AppError("RUNNER_ORDER_CHANGED");
    }
    if (!provider || !next) {
      return c.json({ saved: false, steps: describe(presented.order.steps) });
    }
    const { db, workspace, user } = c.var;
    const stored = JSON.stringify(next);
    const repo = { id: evaluation.repositoryId, fullName: evaluation.repository };
    if (presented.scope === "repository") {
      await saveRepoRunnerOrder(db, workspace.id, repo, stored, user!.id);
    } else {
      await db
        .update(schema.workspace)
        .set({ runnerOrder: stored })
        .where(eq(schema.workspace.id, workspace.id));
    }
    await recordEvent(db, {
      workspaceId: workspace.id,
      actorUserId: user!.id,
      type: "settings.runner_order",
      data: {
        steps: next.steps,
        ...(presented.scope === "repository" && { repository: repo.fullName }),
        via: "cli",
      },
    });
    return c.json({ saved: true, scope: presented.scope, steps: describe(next.steps) });
  })
  .route("/", evaluationHandlers);
