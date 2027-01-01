/**
 * Self-serve account deletion (DELETE /api/me, routes/me.ts).
 *
 * A workspace is a GitHub App installation (#316), so it belongs to the GitHub account the App is
 * installed on. Deleting an account deletes the workspace of the person's own GitHub account and
 * uninstalls the App there. An organization's workspace with other members stays with them. One
 * the person is the last member of is theirs to decide, as GitHub does for an org's last owner:
 * an owner or admin deletes it (uninstalling the App from the org, which stops its routing) or
 * keeps it for the org, and anyone else can't delete their account until someone else signs in
 * to it or an org owner uninstalls the App.
 *
 * A paid plan that still renews on one of those workspaces has to be canceled first (Manage billing
 * on the Plan page): afterwards nobody could, and Stripe would keep charging the card.
 *
 * Everything else that is the person's goes through D1's foreign keys when the user row goes:
 * sessions, the GitHub sign-in and its tokens, memberships, connected machines and their tokens,
 * agent grants and OAuth tokens, notification choices and addresses, and feedback. Activity rows they caused stay
 * in their workspaces with no actor (removeUser in src/operator/admin-delete.ts).
 */
import type { AccountDeletionPlan } from "@relayrunner/api-types";
import { keepsPlan } from "@relayrunner/billing";
import { AppError } from "@relayrunner/errors";
import { balanceMicros } from "./balance.ts";
import { billingState } from "./stripe-customer.ts";
import { and, eq, isNull, sql } from "drizzle-orm";
import { canManage } from "./auth/roles.ts";
import { type Db, schema } from "./db/index.ts";
import type { Env } from "./env.ts";
import { githubFetch } from "./github/github-api.ts";
import { userGitHubId } from "./github/memberships.ts";
import { openGitHubToken } from "./github/user-tokens.ts";
import { log } from "./log.ts";
import { deleteWorkspaces, removeUser } from "./operator/admin-delete.ts";

export async function accountDeletionPlan(db: Db, userId: string): Promise<AccountDeletionPlan> {
  const [workspaces, githubId, machines] = await Promise.all([
    db
      .select({
        id: schema.workspace.id,
        name: schema.workspace.name,
        role: schema.workspaceMember.role,
        accountId: schema.githubInstallation.accountId,
        accountType: schema.githubInstallation.accountType,
        subscriptionStatus: schema.workspaceBilling.subscriptionStatus,
        cancelsAt: schema.workspaceBilling.cancelsAt,
        members: sql<number>`(select count(*) from workspace_member m where m.workspace_id = ${schema.workspace.id})`,
      })
      .from(schema.workspaceMember)
      .innerJoin(schema.workspace, eq(schema.workspace.id, schema.workspaceMember.workspaceId))
      .innerJoin(
        schema.githubInstallation,
        eq(schema.githubInstallation.id, schema.workspace.installationId),
      )
      .leftJoin(
        schema.workspaceBilling,
        eq(schema.workspaceBilling.workspaceId, schema.workspace.id),
      )
      .where(eq(schema.workspaceMember.userId, userId))
      .orderBy(schema.workspace.name),
    userGitHubId(db, userId),
    db
      .select({ count: sql<number>`count(*)` })
      .from(schema.machine)
      .where(and(eq(schema.machine.userId, userId), isNull(schema.machine.revokedAt))),
  ]);
  const plan: AccountDeletionPlan = {
    deleted: [],
    lastMember: [],
    kept: [],
    renewing: [],
    machines: machines[0]?.count ?? 0,
  };
  for (const workspace of workspaces) {
    const { id, name, role, accountId, accountType, members } = workspace;
    const own = accountType === "User" && accountId === githubId;
    if (!own && members > 1) {
      plan.kept.push({ id, name });
      continue;
    }
    if (own) plan.deleted.push({ id, name });
    // An owner or admin got that role from managing the org on GitHub
    // (src/github/memberships.ts), so uninstalling the App there is theirs to do.
    else plan.lastMember.push({ id, name, canDelete: canManage(role) });
    if (keepsPlan(workspace.subscriptionStatus) && !workspace.cancelsAt)
      plan.renewing.push({ id, name });
  }
  return plan;
}

/**
 * Deletes a workspace for its owner and uninstalls the App from its account. Refused while a plan
 * would go on charging, or with credits left: those are rare enough to refund by hand.
 */
export async function deleteWorkspace(env: Env, db: Db, workspaceId: string) {
  const { subscribed, cancelsAt } = await billingState(db, workspaceId);
  if (subscribed && !cancelsAt) throw new AppError("WORKSPACE_PLAN_RENEWS");
  if (await hasCredits(db, [workspaceId])) throw new AppError("WORKSPACE_HAS_CREDITS");
  await deleteWorkspaces(env, db, [workspaceId], { uninstallGitHubApp: true });
}

/** Whether any of the workspaces has money left on its balance. */
export async function hasCredits(db: Db, workspaceIds: string[]) {
  const balances = await Promise.all(workspaceIds.map((id) => balanceMicros(db, id)));
  return balances.some((balance) => balance > 0);
}

/** Whether the plan lets the account go, deleting the last-member workspaces in `ids` with it. */
export function canDeleteAccount(plan: AccountDeletionPlan, ids: string[]) {
  return (
    plan.lastMember.every((workspace) => workspace.canDelete) &&
    ids.every((id) => plan.lastMember.some((workspace) => workspace.id === id))
  );
}

/**
 * Deletes the account as `plan` (accountDeletionPlan, checked with canDeleteAccount) describes it,
 * plus the last-member workspaces in `ids`, uninstalling the App from each deleted workspace's
 * account.
 */
export async function deleteAccount(
  env: Env,
  db: Db,
  userId: string,
  plan: AccountDeletionPlan,
  ids: string[],
) {
  await deleteWorkspaces(env, db, [...plan.deleted.map((workspace) => workspace.id), ...ids], {
    uninstallGitHubApp: true,
  });
  await revokeGitHubGrant(env, db, userId);
  await removeUser(env, db, userId);
}

// Takes RelayRunner off the person's "Authorized GitHub Apps", so its sign-in tokens stop working
// on GitHub too and a later sign-in asks again. Best effort: the account still goes when GitHub
// refuses or the token already ran out (GitHub then forgets the grant on its own).
async function revokeGitHubGrant(env: Env, db: Db, userId: string) {
  const [account] = await db
    .select({ accessToken: schema.account.accessToken })
    .from(schema.account)
    .where(and(eq(schema.account.userId, userId), eq(schema.account.providerId, "github")))
    .limit(1);
  const token =
    account?.accessToken &&
    (await openGitHubToken(env.BETTER_AUTH_SECRET, account.accessToken).catch(() => null));
  if (!token) return;
  await githubFetch(
    { basic: [env.GITHUB_APP_CLIENT_ID, env.GITHUB_APP_CLIENT_SECRET] },
    `/applications/${env.GITHUB_APP_CLIENT_ID}/grant`,
    { method: "DELETE", body: { access_token: token }, allow: [404, 422] },
  ).catch((error: unknown) =>
    log.warn("account.github_grant_revoke_failed", "couldn't revoke the GitHub grant", { error }),
  );
}
