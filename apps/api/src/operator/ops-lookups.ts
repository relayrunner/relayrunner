/**
 * What the operator MCP server (apps/ops, routes/ops.ts) reads: one-call answers over the same
 * tables and helpers as the Admin pages and the operator digest, so the two always agree. Reads
 * only D1 and the dead-letter bucket; nothing here calls GitHub or the Router.
 */
import { AppError } from "@relayrunner/errors";
import { and, desc, eq, gte, inArray, isNull, or, sql } from "drizzle-orm";
import { type Db, schema } from "../db/index.ts";
import { githubUsers, type TokenSource } from "./github-users.ts";
import type { Env } from "../env.ts";
import { DAY_MS } from "../time.ts";
import { listDeadLetters } from "../ingest/dead-letters.ts";
import { routingReport } from "./admin-routing.ts";
import { findIntegrationProblems } from "./integration-issues.ts";
import { internalWorkspaceIds } from "./internal-workspaces.ts";
import {
  buildDigest,
  digestContext,
  digestPeriods,
  type Period,
  zoneMidnight,
} from "./operator-digest.ts";
import { parseGithubIds } from "./test-accounts.ts";

/** The most matches a search answers. */
const MAX_MATCHES = 10;

// Case-insensitive "contains", with no LIKE wildcards to escape.
const contains = (column: Parameters<typeof sql>[1], query: string) =>
  sql`instr(lower(${column}), ${query.toLowerCase()}) > 0`;

export const iso = (date: Date | null) => date?.toISOString() ?? null;

// Rows grouped by workspace don't need to repeat it.
function omitWorkspaceId<T extends { workspaceId: string }>(row: T): Omit<T, "workspaceId"> {
  const { workspaceId: _workspaceId, ...rest } = row;
  return rest;
}

/** Open health issues (failing crons and tasks, integrations, runners), newest first. */
async function openHealthIssues(db: Db, workspaceIds?: string[]) {
  const issue = schema.healthIssue;
  const rows = await db
    .select()
    .from(issue)
    .where(isNull(issue.clearedAt))
    .orderBy(desc(issue.firstFailedAt));
  const mentions = (key: string) => !workspaceIds || workspaceIds.some((id) => key.includes(id));
  return rows
    .filter((row) => mentions(row.key))
    .map((row) => ({
      key: row.key,
      kind: row.kind,
      error: row.error,
      failures: row.failures,
      since: iso(row.firstFailedAt),
      alerted: row.alerts > 0,
    }));
}

/** One look at production health: open issues, recent dead letters, routing over 24 hours. */
export async function opsStatus(env: Env, db: Db, now = new Date()) {
  const [issues, letters, routing] = await Promise.all([
    openHealthIssues(db),
    listDeadLetters(env.DEAD_LETTERS, { limit: 200, now }),
    routingReport(env, db),
  ]);
  const since = now.getTime() - DAY_MS;
  const recent = letters.deadLetters.filter((l) => Date.parse(l.deadLetteredAt) >= since);
  return {
    healthIssues: issues,
    deadLetters: {
      last24h: recent.length,
      // More than one page of dead letters: the count above is a floor.
      atLeast: letters.nextCursor !== null && recent.length === letters.deadLetters.length,
      byEvent: countBy(recent.map((l) => l.event)),
      newest: letters.deadLetters[0] ?? null,
    },
    routing: {
      ...routing.totals,
      reasons: routing.reasons.slice(0, 5),
      workspaces: routing.workspaces.filter((w) => w.unroutable > 0).slice(0, 5),
    },
  };
}

function countBy(values: string[]) {
  const counts: Record<string, number> = {};
  for (const value of values) counts[value] = (counts[value] ?? 0) + 1;
  return counts;
}

/** Workspaces whose id, slug, name or GitHub account login contains `query`, with what operators ask about. */
export async function findWorkspaces(db: Db, query: string, now = new Date()) {
  const w = schema.workspace;
  const install = schema.githubInstallation;
  const matches = await db
    .select({ workspace: w, install })
    .from(w)
    .innerJoin(install, eq(install.id, w.installationId))
    .where(
      or(
        eq(w.id, query),
        contains(w.slug, query),
        contains(w.name, query),
        contains(install.accountLogin, query),
      ),
    )
    .orderBy(desc(w.createdAt))
    .limit(MAX_MATCHES);
  if (matches.length === 0) return { workspaces: [] };
  const ids = matches.map((row) => row.workspace.id);
  const since = new Date(now.getTime() - DAY_MS);
  const [members, machines, routed, internal, issues] = await Promise.all([
    db
      .select({
        workspaceId: schema.workspaceMember.workspaceId,
        userId: schema.user.id,
        name: schema.user.name,
        email: schema.user.email,
        role: schema.workspaceMember.role,
      })
      .from(schema.workspaceMember)
      .innerJoin(schema.user, eq(schema.user.id, schema.workspaceMember.userId))
      .where(inArray(schema.workspaceMember.workspaceId, ids)),
    workspaceMachines(db, ids),
    db
      .select({
        workspaceId: schema.routeDecision.workspaceId,
        step: schema.routeDecision.step,
        jobs: sql<number>`count(*)`,
      })
      .from(schema.routeDecision)
      .where(
        and(
          inArray(schema.routeDecision.workspaceId, ids),
          gte(schema.routeDecision.createdAt, since),
        ),
      )
      .groupBy(schema.routeDecision.workspaceId, schema.routeDecision.step),
    internalWorkspaceIds(db),
    openHealthIssues(db, ids),
  ]);
  const membersOf = Map.groupBy(members, (row) => row.workspaceId);
  const machinesOf = Map.groupBy(machines, (row) => row.workspaceId);
  const routedOf = Map.groupBy(routed, (row) => row.workspaceId);
  return {
    workspaces: matches.map(({ workspace, install }) => ({
      id: workspace.id,
      name: workspace.name,
      slug: workspace.slug,
      createdAt: iso(workspace.createdAt),
      internal: internal.has(workspace.id),
      github: {
        installationId: install.id,
        account: install.accountLogin,
        accountType: install.accountType,
        repositorySelection: install.repositorySelection,
        suspendedAt: iso(install.suspendedAt),
      },
      members: (membersOf.get(workspace.id) ?? []).map(omitWorkspaceId),
      machines: (machinesOf.get(workspace.id) ?? []).map(omitWorkspaceId),
      // Router decisions in the last 24 hours by the step that took the job (null: couldn't route).
      routed24h: Object.fromEntries(
        (routedOf.get(workspace.id) ?? []).map((row) => [row.step ?? "unroutable", row.jobs]),
      ),
      healthIssues: issues.filter((issue) => issue.key.includes(workspace.id)),
    })),
  };
}

/** Each workspace's machines that haven't been revoked: adopted GitHub runners and shared or connected ones. */
async function workspaceMachines(db: Db, workspaceIds: string[]) {
  const m = schema.machine;
  const fields = {
    id: m.id,
    name: m.name,
    source: m.source,
    os: m.os,
    lastSeenAt: m.lastSeenAt,
    pausedAt: m.pausedAt,
  };
  const [adopted, linked] = await Promise.all([
    db
      .select({ ...fields, workspaceId: sql<string>`${m.workspaceId}` })
      .from(m)
      .where(and(inArray(m.workspaceId, workspaceIds), isNull(m.revokedAt))),
    db
      .select({ ...fields, workspaceId: schema.machineWorkspace.workspaceId })
      .from(schema.machineWorkspace)
      .innerJoin(m, eq(m.id, schema.machineWorkspace.machineId))
      .where(and(inArray(schema.machineWorkspace.workspaceId, workspaceIds), isNull(m.revokedAt))),
  ]);
  return [...adopted, ...linked].map((row) => ({
    ...row,
    lastSeenAt: iso(row.lastSeenAt),
    pausedAt: iso(row.pausedAt),
  }));
}

/**
 * Users whose id, email or name contains `query`, with their workspaces and GitHub account (the
 * login looked up with `githubToken`, the operator's own).
 */
export async function findUsers(db: Db, query: string, githubToken: TokenSource) {
  const u = schema.user;
  const users = await db
    .select({
      id: u.id,
      name: u.name,
      email: u.email,
      role: u.role,
      createdAt: u.createdAt,
      legalAgreedAt: u.legalAgreedAt,
    })
    .from(u)
    .where(or(eq(u.id, query), contains(u.email, query), contains(u.name, query)))
    .orderBy(desc(u.createdAt))
    .limit(MAX_MATCHES);
  if (users.length === 0) return { users: [] };
  const ids = users.map((user) => user.id);
  const [workspaces, sessions, github] = await Promise.all([
    db
      .select({
        userId: schema.workspaceMember.userId,
        id: schema.workspace.id,
        name: schema.workspace.name,
        slug: schema.workspace.slug,
        role: schema.workspaceMember.role,
      })
      .from(schema.workspaceMember)
      .innerJoin(schema.workspace, eq(schema.workspace.id, schema.workspaceMember.workspaceId))
      .where(inArray(schema.workspaceMember.userId, ids)),
    db
      .select({
        userId: schema.session.userId,
        lastSeenAt: sql<number | null>`max(${schema.session.updatedAt})`,
      })
      .from(schema.session)
      .where(inArray(schema.session.userId, ids))
      .groupBy(schema.session.userId),
    githubUsers(db, ids, githubToken),
  ]);
  const workspacesOf = Map.groupBy(workspaces, (row) => row.userId);
  const seen = new Map(sessions.map((row) => [row.userId, row.lastSeenAt]));
  return {
    users: users.map((user) => {
      const lastSeen = seen.get(user.id);
      return {
        ...user,
        createdAt: iso(user.createdAt),
        legalAgreedAt: iso(user.legalAgreedAt),
        // The newest dashboard session's last refresh; agents and the CLI don't count.
        lastSeenAt: lastSeen ? new Date(lastSeen).toISOString() : null,
        github: github.get(user.id) ?? null,
        workspaces: (workspacesOf.get(user.id) ?? []).map(({ id, name, slug, role }) => ({
          id,
          name,
          slug,
          role,
        })),
      };
    }),
  };
}

/** Every open integration problem, with its workspace's name. */
export async function installHealth(db: Db) {
  const problems = await findIntegrationProblems(db);
  const ids = [...new Set(problems.map((problem) => problem.workspaceId))];
  const names = ids.length
    ? await db
        .select({ id: schema.workspace.id, name: schema.workspace.name })
        .from(schema.workspace)
        .where(inArray(schema.workspace.id, ids))
    : [];
  const nameOf = new Map(names.map((row) => [row.id, row.name]));
  return {
    problems: problems.map(({ key, workspaceId, summary }) => ({
      key,
      workspaceId,
      workspace: nameOf.get(workspaceId) ?? null,
      summary,
    })),
  };
}

/**
 * One routed run, found by a job id in it or by its run id: its jobs as GitHub reported them,
 * each pick's route decision (steps skipped and why, the runner it got, whether it waited), the
 * machines the jobs went to, and automatic retries. Only runs RelayRunner routed are kept, and only
 * for the raw retention window.
 */
export async function jobTrace(db: Db, { jobId, runId }: { jobId?: number; runId?: number }) {
  const job = schema.workflowJob;
  let run = runId;
  if (jobId !== undefined) {
    const [row] = await db.select({ runId: job.runId }).from(job).where(eq(job.id, jobId)).limit(1);
    run = row?.runId;
  }
  if (run === undefined) {
    throw new AppError("NOT_FOUND", {
      message: "No routed run has that job. Only runs that went through the Router are kept.",
    });
  }
  const jobs = await db.select().from(job).where(eq(job.runId, run)).orderBy(job.githubCreatedAt);
  if (jobs.length === 0) throw new AppError("NOT_FOUND", { message: "No routed run has that id." });
  // The decision and retry indexes start with the repository, so name it to use them.
  const { repositoryId } = jobs[0]!;
  const decision = schema.routeDecision;
  const retry = schema.jobRetry;
  const [decisions, retries] = await Promise.all([
    db
      .select()
      .from(decision)
      .where(and(eq(decision.repositoryId, repositoryId), eq(decision.runId, run)))
      .orderBy(decision.createdAt),
    db
      .select()
      .from(retry)
      .where(and(eq(retry.repositoryId, repositoryId), eq(retry.runId, run))),
  ]);
  const machineIds = [
    ...new Set(jobs.map((row) => row.machineId).filter((id): id is string => id !== null)),
  ];
  const machines = machineIds.length
    ? await db
        .select({ id: schema.machine.id, name: schema.machine.name, source: schema.machine.source })
        .from(schema.machine)
        .where(inArray(schema.machine.id, machineIds))
    : [];
  const workspaceId = decisions[0]?.workspaceId ?? null;
  return {
    runId: run,
    repository: jobs[0]!.repositoryFullName,
    workspaceId,
    jobs: jobs.map((row) => ({
      id: row.id,
      kind: row.kind,
      attempt: row.runAttempt,
      workflow: row.workflowName,
      name: row.name,
      labels: row.labels,
      status: row.status,
      conclusion: row.conclusion,
      runner: row.runnerName,
      machineId: row.machineId,
      ranSteps: row.ranSteps,
      createdAt: iso(row.githubCreatedAt),
      startedAt: iso(row.startedAt),
      completedAt: iso(row.completedAt),
    })),
    decisions: decisions.map((row) => ({
      attempt: row.runAttempt,
      pickJobId: row.pickJobId,
      step: row.step,
      runner: row.runner,
      skipped: row.skipped,
      notInOrder: row.notInOrder,
      ownOrder: row.ownOrder,
      orderName: row.orderName,
      reason: row.reason,
      waitedAt: iso(row.waitedAt),
      triggeredBy: row.triggeredByLogin,
      at: iso(row.createdAt),
    })),
    machines,
    retries: retries.map((row) => ({
      attempt: row.runAttempt,
      jobId: row.jobId,
      kind: row.kind,
      runner: row.runner,
      failedStep: row.failedStep,
      status: row.status,
      error: row.error,
      at: iso(row.createdAt),
    })),
  };
}

/**
 * The operator digest for one day (US Eastern, the digest's own zone), or the week ending that day,
 * as the text the Slack post falls back to. Without a day: yesterday, as this morning's post had it.
 */
export async function digestFor(
  env: Env,
  db: Db,
  { kind, day }: { kind: "daily" | "weekly"; day?: string },
  now = new Date(),
) {
  let until = digestPeriods(now).day.until.getTime();
  if (day) {
    const [y, m, d] = day.split("-").map(Number);
    // Noon UTC falls inside the same Eastern day.
    until = zoneMidnight(Date.UTC(y!, m! - 1, d!, 12), 1);
  }
  const period: Period = {
    since: new Date(zoneMidnight(until, kind === "daily" ? -1 : -7)),
    until: new Date(until),
  };
  const context = await digestContext(db, parseGithubIds(env.OPERATOR_PINGS_IGNORE_GITHUB_IDS));
  const digest = await buildDigest(db, kind, period, context);
  return { kind, since: iso(period.since), until: iso(period.until), text: digest.text };
}
