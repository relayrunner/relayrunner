/**
 * Operator deletes of workspaces and users, for repeating new-user signup and onboarding tests
 * (routes/admin.ts). Not a user-facing feature: only /api/admin calls these, apart from the shared
 * pieces self-serve account deletion reuses (src/account-deletion.ts).
 *
 * Foreign keys do most of the work (a workspace goes with its installation, and members, invites,
 * machines, route decisions, sessions, sign-in accounts and device codes with theirs), once the
 * biggest tables' rows are gone a batch at a time. This adds what they can't reach: Durable Object
 * storage, other users' active-workspace pointers, RelayRunner's label on adopted GitHub runners,
 * and, when asked, the GitHub App installation itself.
 */
import { queueHistoryMessage } from "../history/copy-queue.ts";
import { and, asc, eq, gte, inArray, lt, sql } from "drizzle-orm";
import { createDb, type Db, prepare, schema } from "../db/index.ts";
import { costDayFlush } from "../ingest/cost-days.ts";
import { jobRollupFlush } from "../ingest/job-rollup.ts";
import { deleteInBatches } from "../ingest/purge.ts";
import type { Env } from "../env.ts";
import { deleteInstallation as uninstallApp } from "../github/github-app.ts";
import { installationIssueKeys } from "../github/installation-queue.ts";
import { findInstallationAndWorkspace, uninstalledInstallations } from "../github/installations.ts";
import { log } from "../log.ts";
import { removeRoutingLabel } from "../machines/machines.ts";
import { DAY_MS, utcDay } from "../time.ts";
import type { DeletedWorkspace } from "@relayrunner/api-types";

export type DeleteOptions = {
  /** Also uninstall the App from the workspaces' GitHub accounts. */
  uninstallGitHubApp: boolean;
};

/**
 * Deletes workspaces. A workspace is its installation (#316), so this forgets the installation:
 * its row goes, and with it the workspace, repos, jobs, timings, runs, usage and adopted GitHub
 * runners. Members' connected machines are theirs (#318) and stay.
 */
export async function deleteWorkspaces(
  env: Env,
  db: Db,
  workspaceIds: string[],
  options: DeleteOptions,
): Promise<DeletedWorkspace[]> {
  if (!workspaceIds.length) return [];
  const [workspaces, machines, installations] = await Promise.all([
    db.select().from(schema.workspace).where(inArray(schema.workspace.id, workspaceIds)),
    db.select().from(schema.machine).where(inArray(schema.machine.workspaceId, workspaceIds)),
    db
      .select({
        id: schema.githubInstallation.id,
        accountId: schema.githubInstallation.accountId,
        accountLogin: schema.githubInstallation.accountLogin,
        workspaceId: schema.workspace.id,
      })
      .from(schema.githubInstallation)
      .innerJoin(
        schema.workspace,
        eq(schema.workspace.installationId, schema.githubInstallation.id),
      )
      .where(inArray(schema.workspace.id, workspaceIds)),
  ]);
  if (!workspaces.length) return [];

  // While the install is still there: take our label off adopted runners.
  for (const machine of machines) {
    if (machine.source === "github" && !machine.revokedAt)
      await removeRoutingLabel(env, db, machine);
  }
  if (options.uninstallGitHubApp) {
    // The uninstall webhook that follows finds nothing left to delete.
    for (const installation of installations) await uninstallApp(env, installation.id);
  }
  await forgetWorkspaces(
    env,
    db,
    workspaces.map((workspace) => workspace.id),
    machines,
  );
  // Installations the workspaces had before the App was installed again hold their older history. A
  // task deletes each, so nobody waits for it.
  const handled = new Set(installations.map((installation) => installation.id));
  const accountIds = installations.map((installation) => installation.accountId);
  for (const id of await uninstalledInstallations(db, accountIds))
    if (!handled.has(id)) await queueForget(env, id);

  return workspaces.map((workspace) => {
    const accounts = installations
      .filter((installation) => installation.workspaceId === workspace.id)
      .map((installation) => installation.accountLogin);
    return {
      id: workspace.id,
      name: workspace.name,
      machines: machines.filter((machine) => machine.workspaceId === workspace.id).length,
      uninstalled: options.uninstallGitHubApp ? accounts : [],
      forgotten: options.uninstallGitHubApp ? [] : accounts,
    };
  });
}

/**
 * Deletes an installation the App is no longer on: its workspace, if it has one, and everything
 * under it, then the installation, whose last jobs and runs may go a few minutes later
 * (forgetInstallationTask). An uninstall alone keeps the workspace (markUninstalled), so this is for
 * an enterprise's installation and for those a deleted workspace had before. GitHub has already
 * removed the runners, so there's no label to take off.
 */
export async function forgetInstallation(env: Env, db: Db, installationId: number) {
  const [workspace] = await db
    .select({ id: schema.workspace.id })
    .from(schema.workspace)
    .where(eq(schema.workspace.installationId, installationId))
    .limit(1);
  if (workspace) {
    const machines = await db
      .select({ id: schema.machine.id })
      .from(schema.machine)
      .where(eq(schema.machine.workspaceId, workspace.id));
    await forgetWorkspaces(env, db, [workspace.id], machines);
    return;
  }
  // An enterprise's, or one whose workspace an earlier try deleted.
  await queueForget(env, installationId, FORGET_DELAY_SECONDS);
  await deleteInstallations(db, [installationId]);
}

/** The `forget-installation` task: deletes more of an installation, and queues itself for the rest. */
export async function forgetInstallationTask(env: Env, installationId: number) {
  if (!(await deleteInstallation(createDb(env.DB), installationId, Date.now() + DELETE_FOR_MS)))
    await queueForget(env, installationId);
}

const queueForget = (env: Env, installationId: number, delaySeconds = 0) =>
  env.INSTALLATION_TASKS.send({ kind: "forget-installation", installationId }, { delaySeconds });

// A webhook may take a minute (PROCESS_LIMIT_MS in ingest/webhook-queue.ts), and an operator or
// someone deleting their account waits for the answer. A queued task deletes what's left by then.
const DELETE_FOR_MS = 20_000;
// Queued before the workspace goes, since nothing leads to its installation after that. By then the
// caller is done with its share.
const FORGET_DELAY_SECONDS = 120;

// Deletes installations whose workspaces are gone, for a while. The task queued for each does the
// rest, also after an error.
async function deleteInstallations(db: Db, ids: number[]) {
  const until = Date.now() + DELETE_FOR_MS;
  for (const id of ids)
    await deleteInstallation(db, id, until).catch((error: unknown) =>
      log.warn("installation.delete_failed", "installation not deleted; a task tries again", {
        installationId: id,
        error,
      }),
    );
}

/**
 * Deletes an installation, its big tables first and a batch at a time: the database stops a statement
 * after 30 seconds, and a long transaction starts over when a short one changes what it read. Each
 * batch stays deleted, so a later call goes on from there. Returns false when it stopped at `until`.
 *
 * Leaves it when it has a workspace. An operator can delete one without uninstalling the App, and
 * GitHub mentioning the installation then makes another.
 */
async function deleteInstallation(db: Db, id: number, until: number) {
  const { githubInstallation, healthIssue, workflowJob, workflowRun } = schema;
  const isUnused = async () => {
    const { installation, workspaceId } = await findInstallationAndWorkspace(db, id);
    return installation !== null && workspaceId === null;
  };
  if (!(await isUnused())) return true;
  if (!(await deleteFinishedJobs(db, id, until))) return false;
  const runs = eq(workflowRun.installationId, id);
  const jobs = eq(workflowJob.installationId, id);
  const jobOrder = [workflowJob.kind, workflowJob.githubCreatedAt];
  if (
    !(await deleteInBatches(db, workflowRun, runs, [workflowRun.githubUpdatedAt], until)) ||
    !(await deleteInBatches(db, workflowJob, jobs, jobOrder, until))
  )
    return false;
  if (!(await isUnused())) return true;
  await db.$client.batch([
    // For jobs that finished since.
    costDayFlush(db, id),
    prepare(db, db.delete(githubInstallation).where(eq(githubInstallation.id, id))),
    // Its tasks' health issues, or they'd stay open and remind operators.
    prepare(db, db.delete(healthIssue).where(inArray(healthIssue.key, installationIssueKeys(id)))),
  ]);
  await queueHistoryMessage({
    kind: "installations_deleted",
    installationIds: [id],
    workspaceIds: [],
    at: Date.now(),
  });
  return true;
}

// Deletes the installation's finished jobs a UTC day at a time, each day's costs going to cost_day
// (src/ingest/cost-days.ts) in the same batch, so its spend history outlives it.
async function deleteFinishedJobs(db: Db, installationId: number, until: number) {
  const t = schema.jobTiming;
  const ofInstallation = eq(t.installationId, installationId);
  for (let from = 0; ;) {
    const [oldest] = await db
      .select({ completedAt: t.completedAt })
      .from(t)
      .where(and(ofInstallation, gte(t.completedAt, new Date(from))))
      .orderBy(asc(t.completedAt))
      .limit(1);
    if (!oldest?.completedAt) return true;
    const start = utcDay(oldest.completedAt.getTime());
    const end = start + DAY_MS;
    await db.$client.batch([
      costDayFlush(db, installationId, start, end),
      prepare(
        db,
        db
          .delete(t)
          .where(
            and(
              ofInstallation,
              gte(t.completedAt, new Date(start)),
              lt(t.completedAt, new Date(end)),
            ),
          ),
      ),
    ]);
    from = end;
    if (Date.now() >= until) return false;
  }
}

// Closes machine sockets and wipes the Durable Objects nothing will call again, clears sessions'
// active-workspace pointers (no foreign key there), then deletes the workspaces and their
// installations. The workspaces go first, so nobody sees one while its jobs are being deleted.
async function forgetWorkspaces(
  env: Env,
  db: Db,
  workspaceIds: string[],
  machines: { id: string }[],
) {
  await Promise.all([
    ...machines.map((machine) => env.MACHINE_LINK.getByName(machine.id).purge()),
    ...workspaceIds.map((id) => env.ROUTER.getByName(id).purge()),
  ]);
  await db
    .update(schema.session)
    .set({ activeWorkspaceId: null })
    .where(inArray(schema.session.activeWorkspaceId, workspaceIds));
  const installations = await db
    .select({ id: schema.workspace.installationId })
    .from(schema.workspace)
    .where(inArray(schema.workspace.id, workspaceIds));
  const installationIds = installations.map((row) => row.id).filter((id) => id !== null);
  // The workspaces' big tables, except the routing decisions: the rollups below still read those.
  const { activityEvent, providerJobUsage } = schema;
  for (const id of workspaceIds) {
    const events = eq(activityEvent.workspaceId, id);
    await deleteInBatches(db, activityEvent, events, [activityEvent.occurredAt]);
    const usage = eq(providerJobUsage.workspaceId, id);
    await deleteInBatches(db, providerJobUsage, usage, [providerJobUsage.finishedAt]);
  }
  // Everything their job rollups would hold goes to job_rollup_day (src/ingest/job-rollup.ts), so
  // their history outlives them. It has to be together with the workspaces: it reads their routing
  // decisions, so once those are gone it can't run again.
  const rollups = await Promise.all(installationIds.map((id) => jobRollupFlush(db, id)));
  for (const id of installationIds) await queueForget(env, id, FORGET_DELAY_SECONDS);
  await db.$client.batch([
    ...rollups.flat(),
    prepare(db, db.delete(schema.workspace).where(inArray(schema.workspace.id, workspaceIds))),
  ]);
  await queueHistoryMessage({
    kind: "installations_deleted",
    installationIds: [],
    workspaceIds,
    at: Date.now(),
  });
  await deleteInstallations(db, installationIds);
}

export type DeleteUserResult =
  | { ok: true; workspaces: DeletedWorkspace[] }
  | { ok: false; error: "not_found" }
  | { ok: false; error: "shared_workspaces"; workspaces: { id: string; name: string }[] };

/**
 * Deletes a user and every workspace they're the only member of. Refuses, changing nothing, when
 * they share a workspace with anyone else, so a real team is never wiped by accident.
 */
export async function deleteUser(
  env: Env,
  db: Db,
  userId: string,
  options: DeleteOptions,
): Promise<DeleteUserResult> {
  const [user] = await db.select().from(schema.user).where(eq(schema.user.id, userId)).limit(1);
  if (!user) return { ok: false, error: "not_found" };

  const memberships = await db
    .select({ workspaceId: schema.workspaceMember.workspaceId })
    .from(schema.workspaceMember)
    .where(eq(schema.workspaceMember.userId, userId));
  const workspaceIds = memberships.map((membership) => membership.workspaceId);
  const members = workspaceIds.length
    ? await db
        .select({
          workspaceId: schema.workspaceMember.workspaceId,
          userId: schema.workspaceMember.userId,
          name: schema.workspace.name,
        })
        .from(schema.workspaceMember)
        .innerJoin(schema.workspace, eq(schema.workspace.id, schema.workspaceMember.workspaceId))
        .where(inArray(schema.workspaceMember.workspaceId, workspaceIds))
    : [];
  const shared = new Map<string, string>();
  for (const member of members) {
    if (member.userId !== userId) shared.set(member.workspaceId, member.name);
  }
  if (shared.size) {
    return {
      ok: false,
      error: "shared_workspaces",
      workspaces: [...shared].map(([id, name]) => ({ id, name })),
    };
  }

  const workspaces = await deleteWorkspaces(env, db, workspaceIds, options);
  await removeUser(env, db, userId);
  return { ok: true, workspaces };
}

/**
 * Deletes the user row. Their connected machines are theirs, not a workspace's (#318): close their
 * sockets first, then the rows go with the user. Sessions, sign-in accounts, device codes,
 * memberships, machines, agent grants and invites they sent cascade; rows that only name them as
 * who did something keep the row and clear the name, and member events drop the copied name. Also used by self-serve deletion
 * (src/account-deletion.ts).
 */
export async function removeUser(env: Env, db: Db, userId: string) {
  const machines = await db
    .select({ id: schema.machine.id })
    .from(schema.machine)
    .where(eq(schema.machine.userId, userId));
  await Promise.all(machines.map((machine) => env.MACHINE_LINK.getByName(machine.id).purge()));
  // member.joined copies the member's name and email into the event, and member.removed (when
  // they left) their name. The events stay in the workspaces' Activity without who it was.
  const mine = eq(schema.activityEvent.actorUserId, userId);
  await db.batch([
    db
      .update(schema.activityEvent)
      .set({
        data: sql`json_set(${schema.activityEvent.data}, '$.name', ${DELETED_ACCOUNT_NAME}, '$.email', '')`,
      })
      .where(and(mine, eq(schema.activityEvent.type, "member.joined"))),
    db
      .update(schema.activityEvent)
      .set({
        data: sql`json_set(${schema.activityEvent.data}, '$.memberName', ${DELETED_ACCOUNT_NAME})`,
      })
      .where(
        and(
          mine,
          eq(schema.activityEvent.type, "member.removed"),
          sql`cast(json_extract(${schema.activityEvent.data}, '$.left') as boolean)`,
        ),
      ),
    // Feedback they emailed isn't tied to their account, only to the address they wrote from.
    db
      .delete(schema.feedback)
      .where(
        sql`${schema.feedback.id} in (select fe.feedback_id from feedback_email fe where fe.address = (select lower(u.email) from "user" u where u.id = ${userId}))`,
      ),
    db.delete(schema.user).where(eq(schema.user.id, userId)),
  ]);
  await queueHistoryMessage({
    kind: "users_deleted",
    userIds: [userId],
    machineIds: machines.map((machine) => machine.id),
  });
}

/** The name member events show for someone whose account was deleted. */
export const DELETED_ACCOUNT_NAME = "Deleted account";
