import { deleteWorkspace } from "../account-deletion.ts";
import { recordEvent } from "../ingest/activity-log.ts";
import { openAlerts } from "../alerts/open-alerts.ts";
import { clearStall } from "../alerts/provider-stalls.ts";
import {
  dashboardJobType,
  jobTypeSettingSchema,
  setDashboardJobType,
} from "../ai/job-type-settings.ts";
import { stableWorkflowName } from "../ai/job-type.ts";
import { inWorkspace as installedIn, matrixName } from "../reports/job-sql.ts";
import {
  readRunnerOrder,
  readRetrySettings,
  rejectUnsupportedStepFields,
  retrySettingsSchema,
  type RunnerOrder,
  runnerOrderSchema,
  hasSpendLimit,
  isDisconnectable,
  isResetDay,
  MAX_ROUTER_NAME_LENGTH,
  nextReset,
  routerNameOf,
} from "@relayrunner/runner-order";
import { and, asc, count, eq, inArray, isNotNull, isNull } from "drizzle-orm";
import { type Context, Hono } from "hono";
import { z } from "zod";
import { createMiddleware } from "hono/factory";
import { agentWorkspaceId } from "../auth/agent-auth.ts";
import type { AppEnv } from "../app.ts";
import { createDb, schema, type Db } from "../db/index.ts";
import { isWorkspaceMember } from "../github/installations.ts";
import { inWorkspace } from "../machines/machines.ts";
import { accountUsage } from "../providers/minutes/actions-billing.ts";
import { setEnterpriseTrial } from "../providers/minutes/enterprise-trial.ts";
import {
  isIncludedMinutes,
  setIncludedMinutes,
} from "../providers/minutes/included-minutes-setting.ts";
import { evaluateFlags, isWorkspaceFlagOn } from "../flags.ts";
import { workspaceTrial } from "../workspace-plan.ts";
import { requireUser, waitUntil } from "../middleware/session.ts";
import { requireCurrentMemberships, requireWorkspace } from "../middleware/workspace.ts";
import { canManage, requireManager } from "../auth/roles.ts";
import { assertCanEditRepo, canEditRepo, editableRepos } from "../github/repo-access.ts";
import { findRepo, publicRepos } from "../github/repositories.ts";
import {
  countRouterConfigs,
  listRouterConfigs,
  listRepoRunnerOrders,
  renameRouter,
  routerNames,
  routerOrder,
  presentRunnerOrder,
  removeRouterConfig,
  removeRepoRunnerOrder,
  resolveRunnerOrder,
  saveRouterConfig,
  setDefaultRouter,
  updateOwnOrder,
} from "../routing/runner-orders.ts";
import { BALANCE_KEY, HOSTED_PROVIDER_IDS, type HostedProviderId } from "@relayrunner/providers";
import {
  resetProviderSpend,
  setResetDay,
  workspaceSpendTotals,
} from "../providers/prices/provider-spend.ts";
import { workspaceProviderApps } from "../providers/connections/provider-apps.ts";
import { providerSetup } from "../providers/connections/provider-setup.ts";
import { disconnect, planDisconnect } from "../providers/connections/disconnect.ts";
import { githubIdOf } from "../github/installation-ids.ts";
import { present } from "./github.ts";
import { AppError } from "@relayrunner/errors";
import { annotate } from "../tracing.ts";
import { routerSetup } from "../reports/router-setup.ts";
import { reposStale, trySyncRepositories } from "../github/repo-sync.ts";
import { jobEstimates } from "../reports/job-estimates.ts";
import { routeOutcomes } from "../reports/route-outcomes.ts";
import { routerWeek } from "../reports/router-week.ts";
import { unroutableReport } from "../reports/unroutable.ts";
import { chartBuckets, requireWindow } from "../reports/report-window.ts";
import { RAW_RETENTION_DAYS } from "../time.ts";
import { runnerGroupCheck } from "../github/runner-group-check.ts";
import { repoChecks } from "../checks/repo-checks.ts";
import { resetDay, resetDays } from "../providers/minutes/reset-days.ts";
import { loadWorkspacePriceBook } from "../providers/prices/prices.ts";
import { changeActor, changeSetting, recordChange } from "../auth/changes.ts";
import { DEFAULT_AUTO_SIZE } from "@relayrunner/providers";
import { deleteAiAnswers, hasAiAnswers, setWorkspaceAi } from "../ai/settings.ts";
import {
  autoJobSettingSchema,
  autoSizeSchema,
  getAutoJob,
  listAutoJobs,
  planAutoJobs,
  plannedSizesSchema,
  setAutoJob,
} from "../routing/auto-jobs.ts";
import { lastUnstarted } from "../routing/unstarted-matrix.ts";
import { log } from "../log.ts";
import { workspaceEnterprises } from "../github/enterprise.ts";
import { linkedProvider } from "../providers/catalog/provider-listing.ts";
import {
  type AutoJobs,
  MAX_INCLUDED_MINUTES,
  type ProviderDisconnect,
} from "@relayrunner/api-types";

// Any member of the workspace in the path. Someone outside it gets a 404, so ids don't leak.
// An agent token (agent-auth.ts) only reaches the workspaces it was granted, and changes one only
// where it's allowed changes.
const requireMember = createMiddleware<AppEnv>(async (c, next) => {
  const workspaceId = c.req.param("id") ?? "";
  annotate({ "relayrunner.workspace_id": workspaceId });
  if (c.var.agent && agentWorkspaceId(c.var.agent, workspaceId, c.req.method) === null) {
    throw new AppError("NOT_FOUND");
  }
  const userId = c.var.user!.id;
  await requireCurrentMemberships(c, userId);
  // A miss asks the primary, in case the replica hasn't caught up with a new workspace.
  const membership =
    (await isWorkspaceMember(c.var.db, workspaceId, userId)) ??
    (await isWorkspaceMember(createDb(c.env.DB), workspaceId, userId));
  if (!membership) throw new AppError("NOT_FOUND");
  c.set("role", membership.role);
  await next();
});

// Creating, listing and switching workspaces goes through Better Auth's organization endpoints
// (/api/auth/organization/*). This adds the gateway's view of the active workspace.
export const workspaceRoutes = new Hono<AppEnv>()
  .get("/current", requireUser, requireWorkspace, async (c) => {
    const { workspace, role, db } = c.var;
    const [installations, githubId, provider, trial, flags] = await Promise.all([
      db
        .select()
        .from(schema.githubInstallation)
        .where(eq(schema.githubInstallation.id, workspace.installationId))
        .orderBy(asc(schema.githubInstallation.accountLogin)),
      githubIdOf(db, workspace.installationId),
      // The runner provider this workspace speaks for, which gives it a Provider page.
      linkedProvider(db, workspace.id),
      workspaceTrial(db, workspace.id),
      c.req.query("dashboard") === "1" ? evaluateFlags(c) : undefined,
    ]);
    const { runnerOrder: _, ...rest } = workspace;
    // Right after installing on an org, the Setup URL usually lands before GitHub's
    // `installation.created` webhook, which is what names the installer as owner (#317). Until it
    // does, the installer reads as a member. Saying so lets the dashboard wait for it.
    const ownerPending =
      role === "member" &&
      installations.some((row) => row.accountType === "Organization" && !row.installerGithubId);
    return c.json({
      workspace: rest,
      // The dashboard can start this read before its session check finishes.
      ...(flags && { dashboard: { userId: c.var.user!.id, flags } }),
      role,
      ownerPending,
      provider,
      trial,
      installations: installations.map((row) => present({ ...row, githubId })),
    });
  })
  // The enterprise each of the user's workspaces is in (null when none RelayRunner reads), for
  // grouping them in the workspace switcher.
  .get("/enterprises", requireUser, async (c) =>
    c.json({ workspaces: await workspaceEnterprises(c.var.db, c.var.user!.id) }),
  )
  // How many live machines each member owns, keyed by user id, for the Members page (#136).
  // Same filter as GET /api/machines: claimed and not revoked.
  .get("/current/machine-counts", requireUser, requireWorkspace, async (c) => {
    const rows = await c.var.db
      .select({ userId: schema.machine.userId, machines: count() })
      .from(schema.machine)
      .where(
        and(
          inWorkspace(c.var.db, c.var.workspace.id),
          isNotNull(schema.machine.os),
          isNull(schema.machine.revokedAt),
          isNotNull(schema.machine.userId),
        ),
      )
      .groupBy(schema.machine.userId);
    const counts: Record<string, number> = {};
    for (const row of rows) if (row.userId) counts[row.userId] = row.machines;
    return c.json({ counts });
  })
  // What's left to set up, for the sidebar's cue on Runners and Router: whether the workspace has a
  // runner, and whether any job has gone through the Router yet. A runner is a machine (same filter
  // as GET /api/machines) or a runner cloud the Router has sent a job to: a workspace that runs only
  // in the cloud has its runners. Each is one row read off an index.
  .get("/current/setup", requireUser, requireWorkspace, async (c) => {
    const { db } = c.var;
    const workspaceId = c.var.workspace.id;
    const [runner, cloud, routed] = await Promise.all([
      db
        .select({ id: schema.machine.id })
        .from(schema.machine)
        .where(
          and(
            inWorkspace(db, workspaceId),
            isNotNull(schema.machine.os),
            isNull(schema.machine.revokedAt),
          ),
        )
        .limit(1),
      db
        .select({ id: schema.routeDecision.id })
        .from(schema.routeDecision)
        .where(
          and(
            inArray(schema.routeDecision.step, HOSTED_PROVIDER_IDS),
            eq(schema.routeDecision.workspaceId, workspaceId),
          ),
        )
        .limit(1),
      db
        .select({ id: schema.routeDecision.id })
        .from(schema.routeDecision)
        .where(eq(schema.routeDecision.workspaceId, workspaceId))
        .limit(1),
    ]);
    return c.json({ runners: runner.length > 0 || cloud.length > 0, routed: routed.length > 0 });
  })
  // The workspace's default router, whose order jobs walk when their relay names none, or with
  // `?repo=owner/name` the order that repo's jobs walk: that of the router config it's linked to (`router`), its own, or the default router's when it has
  // neither (`scope` says which). With `?router=lite`, the order of the workspace's router by that
  // name, which relays ask for with `router: lite`. The workspace's also names the default
  // (`defaultRouter`) and the first router (`firstRouter`), and lists every router (`routers`), the
  // router configs alone (`routerConfigs`, for older dashboards and CLIs), and the repos that have
  // their own order or are linked (`ownOrders`); a repo's
  // says whether the signed-in user may change it (`canEdit`).
  // `version` changes whenever the order does: pass it back to the PUT to refuse saving over a change
  // made since.
  .get("/:id/runner-order", requireUser, requireMember, async (c) => {
    const id = c.req.param("id");
    const target = await orderTarget(c.var.db, id, c.req.query("repo"), c.req.query("router"));
    if (target.name) {
      const order = await routerOrder(c.var.db, id, target.name);
      if (!order) throw noRouterConfig(target.name);
      return c.json({ ...(await presentRunnerOrder(order)), canEdit: canManage(c.var.role) });
    }
    const { repo } = target;
    if (repo) {
      const [order, canEdit] = await Promise.all([
        resolveRunnerOrder(c.var.db, id, repo.id),
        canEditRepo(c, repo).catch(() => false),
      ]);
      return c.json({
        ...(await presentRunnerOrder(order)),
        repository: repo.fullName,
        repositoryId: repo.id,
        canEdit: order.scope === "repository" && (order.name ? canManage(c.var.role) : canEdit),
      });
    }
    const [order, ownOrders, configs, names] = await Promise.all([
      resolveRunnerOrder(c.var.db, id),
      listRepoRunnerOrders(c.var.db, id),
      listRouterConfigs(c.var.db, id),
      routerNames(c.var.db, id),
    ]);
    const first = order.first ? order : await routerOrder(c.var.db, id, names.first);
    const routerConfigs = configs.map(({ name, stored }) => ({
      name,
      order: readRunnerOrder(stored),
    }));
    return c.json({
      ...(await presentRunnerOrder(order)),
      defaultRouter: order.name ?? names.first,
      firstRouter: names.first,
      routers: [...(first ? [{ name: names.first, order: first.order }] : []), ...routerConfigs],
      ownOrders,
      routerConfigs,
    });
  })
  // Saves the default router's order, or with `?router=` adds or replaces that router. With `?repo=` it
  // changes the router config the repo is linked to, or the order it has of its own; a repo with
  // neither gets none. The workspace's and router configs: owners and admins; a repo's own: they too,
  // and anyone who can push to the repo.
  // Members can read any. Answers the new order and the one it replaced (null for a new config).
  .put("/:id/runner-order", requireUser, requireMember, async (c) => {
    const id = c.req.param("id");
    const target = await orderTarget(c.var.db, id, c.req.query("repo"), c.req.query("router"));
    const { repo } = target;
    const current = repo && (await resolveRunnerOrder(c.var.db, id, repo.id));
    // A linked repo's order is its router config's.
    await assertCanChangeOrder(
      c,
      current?.scope === "repository" && current.name ? undefined : repo,
    );
    if (current?.scope === "workspace")
      throw new AppError("INVALID_REQUEST", {
        message:
          "Repos no longer get their own order. Add a router config, such as lite, and set router: lite on the repo's relay.",
      });
    const parsed = runnerOrderBody.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) {
      const issues = parsed.error.issues.map(({ path, message }) => ({ path, message }));
      throw new AppError("RUNNER_ORDER_INVALID", {
        message: issues[0]?.message,
        details: { issues },
      });
    }
    const { version, ...order } = parsed.data;
    const replaced =
      current ??
      (target.name
        ? await routerOrder(c.var.db, id, target.name)
        : await resolveRunnerOrder(c.var.db, id));
    // Saving a linked repo's order changes its router config.
    const name = replaced?.name ?? target.name;
    const first = replaced?.first;
    const previous = replaced && (await presentRunnerOrder(replaced));
    // Balance isn't offered to everyone yet. The flag has to be on for the workspace, not only the
    // person, because the Router checks it again for each job. An order that already has the step can
    // still be edited.
    const usesBalance = (steps: RunnerOrder["steps"]) => steps.some((s) => s.key === BALANCE_KEY);
    if (
      usesBalance(order.steps) &&
      !(replaced && usesBalance(replaced.order.steps)) &&
      !(await isWorkspaceFlagOn(c.env, "provider-api", id))
    )
      throw new AppError("RUNNER_ORDER_INVALID", {
        message: "Balance isn't available in this workspace yet.",
      });
    // A router config that doesn't exist yet has no version to compare.
    if (version !== undefined && version !== (previous?.version ?? "new")) {
      throw new AppError("RUNNER_ORDER_CHANGED");
    }
    if (name && !previous) await assertRoomForRouterConfig(c.var.db, id);
    const stored = JSON.stringify(order);
    const scope = repo ? "repository" : target.name ? "router" : "workspace";
    await changeSetting(c, id, {
      previous: previous && { scope: previous.scope, order: previous.order },
      next: { scope, order },
      write: () =>
        first
          ? setWorkspace(c.var.db, id, { runnerOrder: stored })
          : name
            ? saveRouterConfig(c.var.db, id, name, stored, c.var.user!.id, !!previous)
            : updateOwnOrder(c.var.db, id, repo!.id, stored, c.var.user!.id),
      event: {
        type: "settings.runner_order",
        data: {
          steps: order.steps,
          ...(name ? { router: name } : repo && { repository: repo.fullName }),
        },
      },
    });
    return c.json({
      ...(await presentRunnerOrder({
        order,
        scope,
        stored,
        ...(name && { name }),
        ...(first && { first }),
      })),
      ...(repo && { repository: repo.fullName }),
      previous: previous?.order ?? null,
    });
  })
  // Renames the router `?router=`, or with `makeDefault` makes it the one jobs walk when their relay
  // names none. Relays that ask for the old name fail until they ask for the new one. Owners and
  // admins.
  .patch("/:id/runner-order", requireUser, requireMember, requireManager, async (c) => {
    const id = c.req.param("id");
    const { db } = c.var;
    const { name: from } = await orderTarget(db, id, undefined, c.req.query("router"));
    if (!from)
      throw new AppError("INVALID_REQUEST", { message: "Say which router with ?router=." });
    const body = (await c.req.json().catch(() => null)) as {
      name?: unknown;
      makeDefault?: unknown;
    } | null;
    if (body?.makeDefault === true) {
      if (body.name !== undefined)
        throw new AppError("INVALID_REQUEST", {
          message: "Rename a router or make it the default, one at a time.",
        });
      const [router, names] = await Promise.all([routerOrder(db, id, from), routerNames(db, id)]);
      if (!router) throw noRouterConfig(from);
      if (names.default !== from)
        await changeSetting(c, id, {
          previous: names.default,
          next: from,
          write: () => setDefaultRouter(db, id, from, !!router.first),
          event: {
            type: "settings.default_router",
            data: { from: names.default, router: from },
          },
        });
      return c.json({ router: from, previous: names.default });
    }
    const to = routerNameOf(body?.name);
    if (!to) throw invalidRouterName();
    const [config, holder] = await Promise.all([
      routerOrder(db, id, from),
      routerOrder(db, id, to),
    ]);
    if (!config) throw noRouterConfig(from);
    if (holder && to !== from)
      throw new AppError("INVALID_REQUEST", { message: `There's already a router named ${to}.` });
    await changeSetting(c, id, {
      previous: from,
      next: to,
      write: () => renameRouter(db, id, from, to, c.var.user!.id),
      event: { type: "settings.router_renamed", data: { from, router: to } },
    });
    return c.json({ router: to, previous: from });
  })
  // Puts `?repo=` back on the workspace's order, or removes the router config `?router=`, whose
  // relays then fail until it's added again. The default router, the first one and one that repos are
  // linked to can't go. Owners and
  // admins, and for a repo anyone who can push to it. Answers the order the repo walks now and the
  // one it had, or the router config's order that went.
  .delete("/:id/runner-order", requireUser, requireMember, async (c) => {
    const id = c.req.param("id");
    const { repo, name } = await orderTarget(
      c.var.db,
      id,
      c.req.query("repo"),
      c.req.query("router"),
    );
    if (name) {
      await assertCanChangeOrder(c);
      const previous = await routerOrder(c.var.db, id, name);
      if (!previous) throw noRouterConfig(name);
      if ((await routerNames(c.var.db, id)).default === name)
        throw new AppError("INVALID_REQUEST", {
          message: `${name} is the default router. Make another router the default first.`,
        });
      if (previous.first)
        throw new AppError("INVALID_REQUEST", {
          message: `${name} is the workspace's first router, which can't be deleted.`,
        });
      const linked = (await listRepoRunnerOrders(c.var.db, id)).filter((r) => r.router === name);
      if (linked.length > 0)
        throw new AppError("INVALID_REQUEST", {
          message: `${linked.map((r) => r.repository).join(", ")} ${linked.length === 1 ? "uses" : "use"} ${name}. Put ${linked.length === 1 ? "it" : "them"} back on the workspace's order first.`,
        });
      await changeSetting(c, id, {
        previous: previous.order,
        next: null,
        write: () => removeRouterConfig(c.var.db, id, name),
        event: { type: "settings.runner_order_removed", data: { router: name } },
      });
      return c.json({ router: name, previous: previous.order });
    }
    if (!repo)
      throw new AppError("INVALID_REQUEST", {
        message: "Say which repo with ?repo=, or which router config with ?router=.",
      });
    await assertCanChangeOrder(c, repo);
    const previous = await resolveRunnerOrder(c.var.db, id, repo.id);
    await changeSetting(c, id, {
      previous: previous.scope,
      next: "workspace",
      write: () => removeRepoRunnerOrder(c.var.db, id, repo.id),
      event: { type: "settings.runner_order_removed", data: { repository: repo.fullName } },
    });
    const now = previous.scope === "workspace" ? previous : await resolveRunnerOrder(c.var.db, id);
    return c.json({
      ...(await presentRunnerOrder(now)),
      repository: repo.fullName,
      previous: previous.order,
    });
  })
  // Which hosted providers' GitHub Apps the workspace's org has installed, for the Router's Add
  // step menu. Null when we can't tell: a personal account (GitHub only lists an org's apps), or
  // the read failed.
  .get("/:id/provider-apps", requireUser, requireMember, async (c) => {
    const { installed } = await workspaceProviderApps(c.env, c.var.db, c.req.param("id"));
    return c.json({ installed });
  })
  // How far each runner cloud is set up (its app, account link and Router steps) with the dashboard
  // page that finishes it, for agents (src/providers/connections/provider-setup.ts). `provider`
  // narrows it to one. Any member can look.
  .get("/:id/provider-setup", requireUser, requireMember, async (c) =>
    c.json(
      await providerSetup(
        c.env,
        c.var.db,
        c.req.param("id"),
        c.var.user!.id,
        c.req.query("provider") || undefined,
      ),
    ),
  )
  // The Router page's setup panel: recent workflows, routed or not, and the hosted labels jobs
  // ran on (src/reports/router-setup.ts).
  // An account's repos are read from GitHub again in the background once the last read is over an
  // hour old (src/github/repo-sync.ts), so new pushes reorder the next load's lists.
  .get("/:id/router-setup", requireUser, requireMember, async (c) => {
    const id = c.req.param("id");
    const workspace = await c.var.db
      .select({ installationId: schema.workspace.installationId })
      .from(schema.workspace)
      .where(eq(schema.workspace.id, id))
      .get();
    const installationId = workspace?.installationId ?? null;
    const defer = waitUntil(c);
    if (defer && installationId !== null && (await reposStale(c.var.db, installationId)))
      defer(trySyncRepositories(c.env, c.var.db, installationId));
    return c.json(await routerSetup(c.var.db, id));
  })
  // Jobs whose relay hands their runner to the Router (`auto`), with the size and first provider
  // set for each, and the workspace's default size (src/routing/auto-jobs.ts).
  // `canEdit` says whether the signed-in user may change the job: owners and admins may change
  // any, and anyone who can push to the job's repo on GitHub may change its jobs.
  .get("/:id/auto-jobs", requireUser, requireMember, async (c) => {
    const id = c.req.param("id");
    const { db, role, user } = c.var;
    const [row, jobs] = await Promise.all([settings(db, id), listAutoJobs(db, id)]);
    const [editable, unstarted] = await Promise.all([
      canManage(role)
        ? null
        : editableRepos(
            c.env,
            db,
            user!.id,
            jobs.map((job) => job.repositoryId),
          ),
      lastUnstarted(db, id, jobs),
    ]);
    return c.json({
      size: row.autoSize,
      jobs: jobs.map((job) => ({
        ...job,
        canEdit: !editable || editable.has(job.repositoryId),
        ...(unstarted.has(job.id) && { unstarted: unstarted.get(job.id) }),
      })),
    } satisfies AutoJobs);
  })
  // The default size for auto jobs. Owners and admins, like the order.
  .put("/:id/auto-size", requireUser, requireMember, requireManager, async (c) => {
    const id = c.req.param("id");
    const body = (await c.req.json().catch(() => null)) as { size?: unknown } | null;
    const parsed = autoSizeSchema.safeParse(body?.size);
    if (!parsed.success) throw new AppError("INVALID_REQUEST");
    const size = parsed.data;
    const previous = (await settings(c.var.db, id)).autoSize;
    await changeSetting(c, id, {
      previous,
      next: size,
      write: () => setWorkspace(c.var.db, id, { autoSize: size }),
      event: { type: "settings.auto_size", data: { size } },
    });
    return c.json({ size, previous });
  })
  // One auto job's size and the provider it tries first; one left out stays as it is. Owners and
  // admins, and anyone who can push to the job's repo: they could set its runner in the workflow
  // file anyway.
  .put("/:id/auto-jobs/:jobId", requireUser, requireMember, async (c) => {
    const parsed = autoJobSettingSchema.partial().safeParse(await c.req.json().catch(() => null));
    const jobId = Number(c.req.param("jobId"));
    if (!parsed.success || !Number.isSafeInteger(jobId)) throw new AppError("INVALID_REQUEST");
    const id = c.req.param("id");
    const job = await getAutoJob(c.var.db, id, jobId);
    if (!job) throw new AppError("NOT_FOUND");
    const { size, first, repositoryId, repository, workflow, relayJob } = job;
    await assertCanEditRepo(c, { id: repositoryId, fullName: repository }, "its jobs");
    const previous = { size, first };
    const next = { ...previous, ...parsed.data };
    await changeSetting(c, id, {
      previous,
      next,
      write: () => setAutoJob(c.var.db, id, jobId, next, c.var.user!.id),
      event: { type: "settings.job_size", data: { repository, workflow, job: relayJob, ...next } },
    });
    return c.json({ ...next, previous });
  })
  // One job's type on Performance › Job types: a built-in type or any other name, or null to go
  // back to its name or AI (src/ai/job-type-settings.ts). Same people as one job's size. A type
  // the repo's relayrunner.yml sets still wins.
  .put("/:id/job-types", requireUser, requireMember, async (c) => {
    const parsed = jobTypeSettingSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) throw new AppError("INVALID_REQUEST");
    const id = c.req.param("id");
    const { repositoryId, workflow, job: name, type } = parsed.data;
    const repo = schema.githubRepository;
    const [found] = await c.var.db
      .select({ id: repo.id, fullName: repo.fullName })
      .from(repo)
      .where(
        and(
          eq(repo.id, repositoryId),
          isNull(repo.removedAt),
          installedIn(id, repo.installationId),
        ),
      )
      .limit(1);
    if (!found) throw new AppError("NOT_FOUND");
    await assertCanEditRepo(c, found, "its job types");
    const job = {
      repositoryId,
      workflow: stableWorkflowName(workflow),
      job: matrixName(name) ?? name,
    };
    const { db, user } = c.var;
    await changeSetting(c, id, {
      previous: await dashboardJobType(db, id, job),
      next: type,
      write: () => setDashboardJobType(db, id, job, type, user!.id),
      event: {
        type: "settings.job_type",
        data: { repository: found.fullName, workflow, job: job.job, jobType: type },
      },
    });
    return c.json({ type });
  })
  // Which repos the org's Default runner group leaves out, for the "Use this router" panel
  // (src/github/runner-group-check.ts). Null for a personal account, and when GitHub can't be read: the
  // sheet works without it.
  // Which pull request checks each repo turns on in its relayrunner.yml, read from GitHub
  // (src/checks/repo-checks.ts). Read-only: the file is the only switch.
  .get("/:id/repo-checks", requireUser, requireMember, async (c) => {
    const id = c.req.param("id");
    const [installation] = await c.var.db
      .select({ id: schema.githubInstallation.id, login: schema.githubInstallation.accountLogin })
      .from(schema.githubInstallation)
      .where(installedIn(id, schema.githubInstallation.id))
      .limit(1);
    if (!installation) throw new AppError("NOT_FOUND");
    try {
      return c.json(await repoChecks(c.env, c.var.db, id, installation));
    } catch (error) {
      if (error instanceof AppError) throw error;
      log.error("github.repo_checks_failed", "repo checks read failed", {
        installationId: installation.id,
        error,
      });
      throw new AppError("GITHUB_UNAVAILABLE");
    }
  })
  .get("/:id/runner-group-check", requireUser, requireMember, async (c) => {
    const installation = schema.githubInstallation;
    const [row] = await c.var.db
      .select({
        id: installation.id,
        login: installation.accountLogin,
        type: installation.accountType,
      })
      .from(installation)
      .where(installedIn(c.req.param("id"), installation.id))
      .limit(1);
    if (!row) return c.json({ check: null });
    try {
      return c.json({ check: await runnerGroupCheck(c.env, c.var.db, row) });
    } catch (error) {
      log.error("github.runner_group_check_failed", "runner group check failed", {
        installationId: row.id,
        error,
      });
      return c.json({ check: null });
    }
  })
  // Sizes and runners to try first for jobs that don't route yet, saved for
  // their first pick (src/routing/auto-jobs.ts). Same people as one job's size: owners, admins, and anyone
  // who can push to the repo. Answers the jobs it saved.
  .put("/:id/planned-sizes", requireUser, requireMember, async (c) => {
    const parsed = plannedSizesSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) throw new AppError("INVALID_REQUEST");
    const id = c.req.param("id");
    const { db, user } = c.var;
    const repo = schema.githubRepository;
    const [found] = await db
      .select({ id: repo.id, fullName: repo.fullName })
      .from(repo)
      .where(
        and(
          eq(repo.id, parsed.data.repositoryId),
          isNull(repo.removedAt),
          installedIn(id, repo.installationId),
        ),
      )
      .limit(1);
    if (!found) throw new AppError("NOT_FOUND");
    await assertCanEditRepo(c, found, "its jobs");
    const [planned, { userId, ...via }] = await Promise.all([
      planAutoJobs(db, id, found, parsed.data.jobs, user!.id),
      changeActor(c),
    ]);
    await Promise.all(
      planned.map((job) =>
        recordEvent(db, {
          workspaceId: id,
          actorUserId: userId,
          type: "settings.job_size",
          data: {
            repository: found.fullName,
            workflow: job.workflow,
            job: job.relayJob,
            size: job.size,
            first: job.first,
            ...via,
          },
        }),
      ),
    );
    return c.json({
      planned: planned.map(({ workflow, job, size, first }) => ({ workflow, job, size, first })),
    });
  })
  // The workspace's public repos, so the dashboard can mark them wherever it names a repo. Machines
  // never take a public repo's jobs, so it's the visibility that changes where jobs run.
  .get("/:id/public-repos", requireUser, requireMember, async (c) =>
    c.json({ repositories: await publicRepos(c.var.db, c.req.param("id")) }),
  )
  // Whether the Router skips hosted provider runner types that stopped picking up jobs, the ones it
  // skips now (src/routing/provider-health.ts), and how many jobs waited long on each provider
  // lately (src/routing/long-waits.ts). Agents stay off the Router, so they get only the setting.
  .get("/:id/provider-health", requireUser, requireMember, async (c) => {
    const id = c.req.param("id");
    const router = c.var.agent ? null : c.env.ROUTER.getByName(id);
    const [{ skipUnhealthy: enabled }, unhealthy, waits] = await Promise.all([
      settings(c.var.db, id),
      router?.unhealthy(),
      router?.longWaits(),
    ]);
    return c.json({ enabled, unhealthy, waits });
  })
  // What's wrong in the workspace now, as its owners and admins are emailed (src/alerts/open-alerts.ts).
  .get("/:id/alerts", requireUser, requireMember, async (c) =>
    c.json({ alerts: await openAlerts(c.env, c.var.db, c.req.param("id")) }),
  )
  // The Router page's routing outcomes over ?from=&to= (src/reports/route-outcomes.ts), a day at a time
  // from ?origin= (the reader's midnight), or a week at a time past a month.
  .get("/:id/route-outcomes", requireUser, requireMember, async (c) => {
    const query = c.req.query();
    const window = requireWindow(query, { maxDays: RAW_RETENTION_DAYS, defaultDays: 7 });
    const buckets = chartBuckets(window, query.origin);
    return c.json(await routeOutcomes(c.var.db, c.req.param("id"), window, buckets));
  })
  // The jobs the default router routed over ?from=&to=, or with `?repo=` or `?router=` that one's
  // (src/reports/router-week.ts), with days from ?origin= as above.
  .get("/:id/router-week", requireUser, requireMember, async (c) => {
    const id = c.req.param("id");
    const query = c.req.query();
    const window = requireWindow(query, { maxDays: 7, defaultDays: 7 });
    const [{ repo, name: asked }, names] = await Promise.all([
      orderTarget(c.var.db, id, query.repo, query.router),
      routerNames(c.var.db, id),
    ]);
    const buckets = chartBuckets(window, query.origin);
    if (repo) return c.json(await routerWeek(c.var.db, id, window, buckets, { repo }));
    const name = asked ?? names.default;
    const linked = (await listRepoRunnerOrders(c.var.db, id))
      .filter(({ router }) => router === name)
      .map(({ repositoryId, repository }) => ({ id: repositoryId, fullName: repository }));
    const scope = {
      router: name,
      linked,
      first: name === names.first,
      isDefault: name === names.default,
    };
    return c.json(await routerWeek(c.var.db, id, window, buckets, scope));
  })
  // What each routed job should take and cost on every step of the workspace's order, or with
  // `?repo=` or `?router=` of that one's, and what another order would have saved
  // (src/reports/job-estimates.ts).
  .get("/:id/job-estimates", requireUser, requireMember, async (c) => {
    const id = c.req.param("id");
    const { db } = c.var;
    const { repo, name } = await orderTarget(db, id, c.req.query("repo"), c.req.query("router"));
    const order = name
      ? await routerOrder(db, id, name)
      : await resolveRunnerOrder(db, id, repo?.id);
    // Only a router config can be missing: a repo without its own order uses the workspace's.
    if (!order) throw noRouterConfig(name ?? "");
    return c.json(await jobEstimates(db, id, order, repo?.id));
  })
  // Why the workspace's jobs couldn't route over ?from=&to= (src/reports/unroutable.ts).
  .get("/:id/unroutable", requireUser, requireMember, async (c) => {
    const window = requireWindow(c.req.query(), { maxDays: RAW_RETENTION_DAYS, defaultDays: 7 });
    return c.json(await unroutableReport(c.var.db, c.req.param("id"), window));
  })
  // Turns skipping on or off. Owners and admins, like the order.
  .put("/:id/provider-health", requireUser, requireMember, requireManager, async (c) => {
    const body = (await c.req.json().catch(() => null)) as { enabled?: unknown } | null;
    if (typeof body?.enabled !== "boolean") throw new AppError("INVALID_REQUEST");
    const { enabled } = body;
    const id = c.req.param("id");
    const previous = (await settings(c.var.db, id)).skipUnhealthy;
    await changeSetting(c, id, {
      previous,
      next: enabled,
      write: () => setWorkspace(c.var.db, id, { skipUnhealthyRunners: enabled }),
      event: { type: "settings.skip_unhealthy", data: { enabled } },
    });
    return c.json({ enabled, previous });
  })
  // Says the org's GitHub enterprise is on a trial, or no longer is
  // (src/providers/minutes/enterprise-trial.ts). Owners and admins, like the order.
  .put("/:id/enterprise-trial", requireUser, requireMember, requireManager, async (c) => {
    const body = (await c.req.json().catch(() => null)) as { enabled?: unknown } | null;
    if (typeof body?.enabled !== "boolean") throw new AppError("INVALID_REQUEST");
    const { enabled } = body;
    const id = c.req.param("id");
    const installationId = await workspaceInstallation(c.var.db, id);
    const usage = await accountUsage(c.var.db, installationId);
    if (!usage?.enterprise)
      throw new AppError("INVALID_REQUEST", {
        message: "RelayRunner doesn't read a GitHub enterprise's minutes for this org.",
      });
    const previous = !!usage.enterpriseTrialEndsAt;
    // Turning it on again would push its end back, so a repeat changes nothing.
    await changeSetting(c, id, {
      previous,
      next: enabled,
      write: () => setEnterpriseTrial(c.var.db, installationId, enabled),
      event: { type: "settings.enterprise_trial", data: { enabled } },
    });
    return c.json({ enabled, previous });
  })
  // Sets the GitHub account's included minutes a month, or with null goes back to the plan's usual
  // number (src/providers/minutes/included-minutes-setting.ts). Owners and admins, like the order.
  .put("/:id/included-minutes", requireUser, requireMember, requireManager, async (c) => {
    const body = (await c.req.json().catch(() => null)) as { minutes?: unknown } | null;
    const minutes = body?.minutes;
    if (minutes !== null && !isIncludedMinutes(minutes))
      throw new AppError("INVALID_REQUEST", {
        message: `Included minutes are a whole number from 1 to ${MAX_INCLUDED_MINUTES.toLocaleString("en-US")}.`,
      });
    const id = c.req.param("id");
    const installationId = await workspaceInstallation(c.var.db, id);
    const setting = (await accountUsage(c.var.db, installationId))?.includedMinutes;
    if (!setting)
      throw new AppError("INVALID_REQUEST", {
        message:
          "GitHub doesn't share the minutes this account uses yet, so there's nothing to count.",
      });
    const previous = setting.own;
    await changeSetting(c, id, {
      previous,
      next: minutes,
      write: () => setIncludedMinutes(c.var.db, installationId, setting.plan, minutes),
      event: { type: "settings.included_minutes", data: { minutes } },
    });
    return c.json({ minutes, previous });
  })
  // What the workspace's GitHub account has spent against a one-time limit (a spend limit with
  // `once`) on each priced provider since it was last reset, in dollars
  // (src/providers/prices/provider-spend.ts).
  .get("/:id/spend-totals", requireUser, requireMember, async (c) => {
    const installationId = await workspaceInstallation(c.var.db, c.req.param("id"));
    return c.json({ totals: await workspaceSpendTotals(c.var.db, installationId) });
  })
  // Starts a provider's one-time limit over at $0, for a new sign-up credit or after raising one. Owners
  // and admins, like the order. The Router's cached spend catches up within a minute.
  .post(
    "/:id/spend-totals/:provider/reset",
    requireUser,
    requireMember,
    requireManager,
    async (c) => {
      const provider = c.req.param("provider") as HostedProviderId;
      if (!hasSpendLimit(provider)) throw new AppError("NOT_FOUND");
      const id = c.req.param("id");
      const installationId = await workspaceInstallation(c.var.db, id);
      const { previousUsd } = await resetProviderSpend(c.var.db, installationId, provider);
      await recordChange(c, id, {
        type: "settings.provider_spend_reset",
        data: { provider, previousUsd },
      });
      return c.json({ provider, previousUsd });
    },
  )
  // The day of the month each provider's free minutes and monthly spend limit reset on, where it
  // isn't the 1st, and the days connected providers report (src/providers/minutes/reset-days.ts).
  .get("/:id/reset-days", requireUser, requireMember, async (c) => {
    const installationId = await workspaceInstallation(c.var.db, c.req.param("id"));
    return c.json(await resetDays(c.var.db, installationId));
  })
  // Sets one, for a provider whose billing month starts on another day. The day its
  // connection reports, or 1 without one, goes back to following that. Owners and admins, like the order. The Router's cached counts catch up within a minute.
  .put("/:id/reset-days/:provider", requireUser, requireMember, requireManager, async (c) => {
    const provider = c.req.param("provider") as HostedProviderId;
    if (!hasSpendLimit(provider)) throw new AppError("NOT_FOUND");
    const body = (await c.req.json().catch(() => null)) as { day?: unknown } | null;
    const day = body?.day;
    if (!isResetDay(day))
      throw new AppError("INVALID_REQUEST", {
        message: "A reset day is a whole number from 1 to 31.",
      });
    const { db } = c.var;
    const id = c.req.param("id");
    const installationId = await workspaceInstallation(db, id);
    const [previous, book] = await Promise.all([
      resetDay(db, installationId, provider),
      loadWorkspacePriceBook(db, { workspaceId: id }),
    ]);
    await changeSetting(c, id, {
      previous,
      next: day,
      write: () => setResetDay(db, book, installationId, provider, day),
      event: { type: "settings.provider_reset_day", data: { provider, day } },
    });
    return c.json({
      provider,
      day,
      previous,
      resetsAt: nextReset(Date.now(), day).toISOString(),
    });
  })
  // What disconnecting a runner cloud would change (src/providers/connections/disconnect.ts): its
  // steps in each runner order, auto jobs that try it first, jobs whose relay names its labels, and
  // whether a token or sign-in is kept for it. Any member can look.
  .get("/:id/providers/:provider/disconnect", requireUser, requireMember, async (c) => {
    const provider = c.req.param("provider");
    if (!isDisconnectable(provider)) throw new AppError("NOT_FOUND");
    const { plan } = await planDisconnect(c.var.db, c.req.param("id"), provider);
    return c.json(plan);
  })
  // Disconnects it: takes it out of every runner order, puts jobs that tried it first back on the
  // order, and deletes its token or sign-in. Past jobs and synced usage stay. Owners and admins.
  // Refused, with nothing changed, while it's the only step turned on in an order.
  .post(
    "/:id/providers/:provider/disconnect",
    requireUser,
    requireMember,
    requireManager,
    async (c) => {
      const provider = c.req.param("provider");
      if (!isDisconnectable(provider)) throw new AppError("NOT_FOUND");
      const id = c.req.param("id");
      const { plan, done } = await disconnect(c.env, c.var.db, id, provider, c.var.user!.id);
      if (!done)
        throw new AppError("PROVIDER_LAST_STEP", {
          details: ordersOf(plan.orders.filter((order) => order.lastOn)),
        });
      if (plan.orders.length > 0 || plan.firstJobs > 0 || plan.account)
        await recordChange(c, id, {
          type: "settings.provider_disconnected",
          data: {
            provider,
            ...ordersOf(plan.orders),
            firstJobs: plan.firstJobs,
            account: plan.account,
          },
        });
      return c.json(plan);
    },
  )
  // When the workspace turned off AI features (src/ai), or null while they're on (the default), and
  // whether AI has answers saved.
  .get("/:id/ai", requireUser, requireMember, async (c) => {
    const id = c.req.param("id");
    const [{ aiOffAt }, saved] = await Promise.all([
      settings(c.var.db, id),
      hasAiAnswers(c.var.db, id),
    ]);
    return c.json({ offAt: aiOffAt, saved });
  })
  // Turns AI on or off. Owners and admins, like the order.
  .put("/:id/ai", requireUser, requireMember, requireManager, async (c) => {
    const body = (await c.req.json().catch(() => null)) as { enabled?: unknown } | null;
    if (typeof body?.enabled !== "boolean") throw new AppError("INVALID_REQUEST");
    const { enabled } = body;
    const id = c.req.param("id");
    const previous = !(await settings(c.var.db, id)).aiOffAt;
    // Turning it off again would move its off time, so a repeat changes nothing.
    await changeSetting(c, id, {
      previous,
      next: enabled,
      write: () => setWorkspaceAi(c.var.db, id, enabled, c.var.user!.id),
      event: { type: "settings.ai", data: { enabled } },
    });
    return c.json({ enabled, previous });
  })
  // Deletes the answers AI saved (job types, failure causes), on or off. Owners and admins, and not
  // agents: it can't be undone.
  .delete("/:id/ai/answers", requireUser, requireMember, requireManager, async (c) => {
    const id = c.req.param("id");
    await deleteAiAnswers(c.var.db, id);
    await recordChange(c, id, { type: "settings.ai_answers_deleted", data: {} });
    return c.json({ saved: false });
  })
  // Automatic retries of jobs whose runner failed them (src/routing/retries.ts). Off until turned on.
  .get("/:id/retry-settings", requireUser, requireMember, async (c) =>
    c.json((await settings(c.var.db, c.req.param("id"))).retrySettings),
  )
  // Owners and admins, like the order. A setting left out stays as it is.
  .put("/:id/retry-settings", requireUser, requireMember, requireManager, async (c) => {
    const id = c.req.param("id");
    const previous = (await settings(c.var.db, id)).retrySettings;
    const body = (await c.req.json().catch(() => null)) as object | null;
    const parsed = retrySettingsSchema.safeParse(body && { ...previous, ...body });
    if (!parsed.success) throw new AppError("INVALID_REQUEST");
    const next = parsed.data;
    await changeSetting(c, id, {
      previous,
      next,
      write: () => setWorkspace(c.var.db, id, { retrySettings: JSON.stringify(next) }),
      event: { type: "settings.retries", data: next },
    });
    return c.json({ ...next, previous });
  })
  // Deletes the workspace and everything in it (Settings › General). Only an owner signed in to the
  // dashboard, and the body's `confirm` keeps a stray DELETE from doing it.
  .delete("/:id", requireUser, requireMember, async (c) => {
    if (c.var.agent || c.var.role !== "owner")
      throw new AppError("FORBIDDEN", { message: "Only an owner can delete the workspace." });
    const body = z
      .object({ confirm: z.literal(true) })
      .safeParse(await c.req.json().catch(() => null));
    if (!body.success) throw new AppError("INVALID_REQUEST");
    const workspaceId = c.req.param("id");
    await deleteWorkspace(c.env, createDb(c.env.DB), workspaceId);
    log.info("workspace.deleted", "workspace deleted", { workspaceId, userId: c.var.user!.id });
    return c.json({ deleted: true });
  })
  // "Try again now": jobs go to the runner type again. Owners and admins, like the order.
  .delete(
    "/:id/provider-health/:key/:label",
    requireUser,
    requireMember,
    requireManager,
    async (c) => {
      const key = c.req.param("key");
      if (!(HOSTED_PROVIDER_IDS as readonly string[]).includes(key))
        throw new AppError("PROVIDER_UNKNOWN");
      const id = c.req.param("id");
      const label = c.req.param("label");
      await c.env.ROUTER.getByName(id).clearHealth(key, label);
      // Its alert opens again if jobs still don't start.
      await clearStall(createDb(c.env.DB), id, { key, label });
      return c.json({ cleared: true });
    },
  );

// The workspace's routing settings, with defaults for the ones nobody set.
async function settings(db: Db, workspaceId: string) {
  const [row] = await db
    .select({
      autoSize: schema.workspace.autoSize,
      retrySettings: schema.workspace.retrySettings,
      aiOffAt: schema.workspace.aiOffAt,
      skipUnhealthy: schema.workspace.skipUnhealthyRunners,
    })
    .from(schema.workspace)
    .where(eq(schema.workspace.id, workspaceId))
    .limit(1);
  return {
    autoSize: row?.autoSize ?? DEFAULT_AUTO_SIZE,
    retrySettings: readRetrySettings(row?.retrySettings),
    aiOffAt: row?.aiOffAt ?? null,
    skipUnhealthy: row?.skipUnhealthy ?? true,
  };
}

function setWorkspace(
  db: Db,
  workspaceId: string,
  values: Partial<typeof schema.workspace.$inferInsert>,
) {
  return db.update(schema.workspace).set(values).where(eq(schema.workspace.id, workspaceId));
}

// The order a runner order request is for: a repo with `?repo=owner/name` (any case), among the
// workspace's, a router config with `?router=`, or the workspace's when it gives neither.
async function orderTarget(
  db: Db,
  workspaceId: string,
  repoName: string | undefined,
  router: string | undefined,
): Promise<{ repo?: NonNullable<Awaited<ReturnType<typeof findRepo>>>; name?: string }> {
  if (repoName && router)
    throw new AppError("INVALID_REQUEST", { message: "Give ?repo= or ?router=, not both." });
  if (router) {
    const name = routerNameOf(router);
    if (!name) throw invalidRouterName();
    return { name };
  }
  if (!repoName) return {};
  const found = await findRepo(db, { workspaceId }, repoName);
  if (!found)
    throw new AppError("NOT_FOUND", { message: `No repo ${repoName} in this workspace.` });
  return { repo: found };
}

const invalidRouterName = () =>
  new AppError("INVALID_REQUEST", {
    message: `A router config's name is lowercase letters, digits and hyphens, at most ${MAX_ROUTER_NAME_LENGTH} long, such as lite.`,
  });

const noRouterConfig = (name: string) =>
  new AppError("NOT_FOUND", { message: `No router config named ${name} in this workspace.` });

// Router configs a workspace can keep: enough for tiers of jobs, few enough to read on one page.
const MAX_ROUTER_CONFIGS = 20;

async function assertRoomForRouterConfig(db: Db, workspaceId: string) {
  if ((await countRouterConfigs(db, workspaceId)) >= MAX_ROUTER_CONFIGS)
    throw new AppError("INVALID_REQUEST", {
      message: `A workspace can keep ${MAX_ROUTER_CONFIGS} router configs. Remove one first.`,
    });
}

// The orders a provider's disconnect changed, for Activity: the workspace's (null) and repos' own
// in `orders`, router configs in `routers`.
function ordersOf(orders: ProviderDisconnect["orders"]) {
  const routers = orders.flatMap((order) => (order.router ? [order.router] : []));
  return {
    orders: orders.filter((order) => !order.router).map((order) => order.repository),
    ...(routers.length > 0 && { routers }),
  };
}

// The workspace's order and router configs are owners' and admins'. A repo's is theirs too, and anyone's who can push to
// the repo, like its jobs' sizes: they could set its runners in the workflow files anyway.
function assertCanChangeOrder(c: Context<AppEnv>, repo?: { id: number; fullName: string }) {
  if (repo) return assertCanEditRepo(c, repo, "its runner order");
  if (!canManage(c.var.role)) {
    throw new AppError("FORBIDDEN", { message: "Only owners and admins can do that." });
  }
}

// The PUT's body: the order, and optionally the version it was read at. A cap or rule the step's
// provider doesn't take is refused rather than dropped, so the order saved is the one sent.
const runnerOrderBody = z
  .unknown()
  .superRefine(rejectUnsupportedStepFields)
  .pipe(runnerOrderSchema.extend({ version: z.string().optional() }));

/** The GitHub installation a workspace is. */
async function workspaceInstallation(db: Db, workspaceId: string) {
  const [row] = await db
    .select({ installationId: schema.workspace.installationId })
    .from(schema.workspace)
    .where(eq(schema.workspace.id, workspaceId))
    .limit(1);
  if (!row) throw new AppError("NOT_FOUND");
  return row.installationId;
}
