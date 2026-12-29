import { and, desc, eq, gt, inArray, isNotNull, isNull, lt, lte, ne, or, sql } from "drizzle-orm";
import type { Auth } from "../auth/auth.ts";
import { type Db, schema } from "../db/index.ts";
import type { GitHubInstallation } from "./github.ts";
import { runnerScope } from "./runners-api.ts";
import { isExpired, renewingAccount } from "./user-tokens.ts";
import { type InstallActor, queueInstallPing } from "../operator/install-ping-queue.ts";
import { enqueueOperatorPing } from "../operator/ping-queue.ts";
import { Recent } from "../recent.ts";

// Records what GitHub says about an installation: the account it's on, which repos it sees, and
// whether it's suspended. `observedAt` orders updates: a retried `suspend` that lands after a newer
// `unsuspend` is dropped. Callers follow with ensureWorkspace.
export async function upsertInstallation(
  db: Db,
  installation: GitHubInstallation,
  observedAt = new Date(),
) {
  if (!installation.account) return;
  const fields = {
    accountId: installation.account.id,
    accountLogin: installation.account.login,
    accountType: installation.account.type,
    repositorySelection: installation.repository_selection ?? "all",
    suspendedAt: installation.suspended_at ? new Date(installation.suspended_at) : null,
    githubStateAt: observedAt,
    ...(installation.permissions && { permissions: installation.permissions }),
  };
  await db
    .insert(schema.githubInstallation)
    .values({ id: installation.id, ...fields })
    .onConflictDoUpdate({
      target: schema.githubInstallation.id,
      set: { ...fields, updatedAt: new Date() },
      // GitHub never reuses an installation's id, so an uninstalled one stays uninstalled.
      setWhere: and(
        isNull(schema.githubInstallation.uninstalledAt),
        or(
          isNull(schema.githubInstallation.githubStateAt),
          lte(schema.githubInstallation.githubStateAt, observedAt),
        ),
      ),
    });
}

/** Marks an installation uninstalled, which leaves its workspace inactive with everything in it. */
export function markUninstalled(db: Db, installationId: number, at: Date) {
  const table = schema.githubInstallation;
  return db
    .update(table)
    .set({ uninstalledAt: at, suspendedAt: at, updatedAt: new Date() })
    .where(and(eq(table.id, installationId), isNull(table.uninstalledAt)));
}

type Installed = { id: number; accountId: number };

// The account's installations. Enterprises have ids of their own, which can match an account's.
const ofAccounts = (accountIds: number[]) =>
  and(
    inArray(schema.githubInstallation.accountId, accountIds),
    ne(schema.githubInstallation.accountType, "Enterprise"),
  );

/** The uninstalled installations of GitHub accounts, which hold what was under each until then. */
export async function uninstalledInstallations(db: Db, accountIds: number[]) {
  const rows = await db
    .select({ id: schema.githubInstallation.id })
    .from(schema.githubInstallation)
    .where(and(ofAccounts(accountIds), isNotNull(schema.githubInstallation.uninstalledAt)));
  return rows.map((row) => row.id);
}

// The small tables keyed by installation that a workspace takes along to a new one.
const MOVED_WITH_WORKSPACE = [
  schema.includedMinutes,
  schema.enterpriseTrial,
  schema.providerResetDay,
  schema.providerSpendMonth,
  schema.providerSpendTotal,
  // The month's stored jobs, which plans count.
  schema.jobCount,
] as const;

/**
 * Points the workspace of the account's previous installation at `installation`, when the App was
 * uninstalled and installed again. An account has one installation at a time and GitHub's ids only
 * go up, so any older one is gone even if its `deleted` webhook hasn't landed yet.
 */
async function moveWorkspace(db: Db, installation: Installed) {
  const table = schema.githubInstallation;
  const [previous] = await db
    .select({ id: table.id, workspaceId: schema.workspace.id })
    .from(table)
    .innerJoin(schema.workspace, eq(schema.workspace.installationId, table.id))
    .where(and(ofAccounts([installation.accountId]), lt(table.id, installation.id)))
    .orderBy(desc(table.id))
    .limit(1);
  if (!previous) return;
  await db.batch([
    // Only from where it was read, so two calls racing move it once.
    db
      .update(schema.workspace)
      .set({ installationId: installation.id })
      .where(
        and(
          eq(schema.workspace.id, previous.workspaceId),
          eq(schema.workspace.installationId, previous.id),
        ),
      ),
    // Its settings and the spend its caps count. Runs and jobs stay under the old installation.
    ...MOVED_WITH_WORKSPACE.map((moved) =>
      db
        .update(moved)
        .set({ installationId: installation.id })
        .where(
          and(
            eq(moved.installationId, previous.id),
            sql`not exists (select 1 from ${moved} as already where already.installation_id = ${installation.id})`,
          ),
        ),
    ),
    // Runners added from GitHub.
    db
      .update(schema.machine)
      .set({ installationId: installation.id })
      .where(eq(schema.machine.installationId, previous.id)),
    // Together with the move, or the old installation's late `deleted` webhook would find it with
    // neither a workspace nor the mark, and delete the history.
    markUninstalled(db, previous.id, new Date()),
  ]);
  forgetRecentInstallations(previous.id);
}

/** Whether the App is gone from an installation: marked uninstalled, or deleted since. */
export async function isUninstalled(db: Db, installationId: number) {
  const installation = await findInstallation(db, installationId);
  return !installation || installation.uninstalledAt !== null;
}

/** Whether the account has a newer installation, which makes this one long gone. */
async function wasReplaced(db: Db, installation: Installed) {
  const table = schema.githubInstallation;
  const [newer] = await db
    .select({ id: table.id })
    .from(table)
    .where(and(ofAccounts([installation.accountId]), gt(table.id, installation.id)))
    .limit(1);
  return Boolean(newer);
}

/**
 * The statement that records what an installation granted, as GET /app/installations lists it at
 * `observedAt`. It writes only when that changed, and never over a newer webhook's view.
 */
export function recordPermissions(
  db: Db,
  installationId: number,
  permissions: Record<string, string>,
  observedAt: Date,
) {
  const table = schema.githubInstallation;
  const json = JSON.stringify(permissions);
  return db
    .update(table)
    .set({ permissions })
    .where(
      and(
        eq(table.id, installationId),
        or(isNull(table.githubStateAt), lte(table.githubStateAt, observedAt)),
        sql`${table.permissions} is distinct from ${json}`,
      ),
    );
}

/** The avatar GitHub serves for an account, by its numeric id (stable across renames). */
export function accountAvatarUrl(accountId: number) {
  return `https://avatars.githubusercontent.com/u/${accountId}?v=4`;
}

/** An enterprise's avatar, which GitHub serves by the enterprise's id under /b/ rather than /u/. */
export function enterpriseAvatarUrl(enterpriseId: number) {
  return `https://avatars.githubusercontent.com/b/${enterpriseId}?v=4`;
}

/**
 * The installation's workspace (#316), made the first time we hear of the installation (the Setup
 * URL or the `installation.created` webhook, whichever lands first) and renamed after the account
 * on every later call. One upsert on installation_id, so the two racing can't make two. When the
 * account had the App before, its workspace comes back instead (moveWorkspace). Returns the
 * workspace id, or null if the installation hasn't been recorded (upsertInstallation first) or is
 * gone from GitHub.
 * `actor` is who installed it, when the `created` webhook says.
 */
export async function ensureWorkspace(
  db: Db,
  installationId: number,
  actor: InstallActor = { sender: null, enterprise: null },
) {
  const { installation, workspaceId } = await findInstallationAndWorkspace(db, installationId);
  // An enterprise install only reads its enterprise's billing (src/github/enterprise.ts): no workspace.
  if (!installation || installation.accountType === "Enterprise") return null;
  if (installation.uninstalledAt || (await wasReplaced(db, installation))) return null;
  if (!workspaceId) await moveWorkspace(db, installation);
  const fields = {
    name: installation.accountLogin,
    slug: installation.accountLogin.toLowerCase(),
    logo: accountAvatarUrl(installation.accountId),
  };
  const upsert = (slug: string) =>
    db
      .insert(schema.workspace)
      .values({ id: crypto.randomUUID(), installationId, ...fields, slug })
      .onConflictDoUpdate({
        target: schema.workspace.installationId,
        set: { ...fields, slug },
      })
      .returning({ id: schema.workspace.id, createdAt: schema.workspace.createdAt });
  let row: { id: string; createdAt: Date };
  try {
    [row] = (await upsert(fields.slug)) as [typeof row];
  } catch (error) {
    // Another workspace still holds the login as its slug: an account renamed to a login another
    // install had, before that one's rename reached us. Installation ids never collide.
    if (!String(error).includes("workspace.slug")) throw error;
    [row] = (await upsert(`${fields.slug}-${installationId}`)) as [typeof row];
  }
  // A workspace made just now: tell operators, along with related installs (the consumer posts it once).
  if (
    row.createdAt.getTime() > Date.now() - NEW_WORKSPACE_MS &&
    !(await queueInstallPing(db, { kind: "install", workspaceId: row.id, ...actor }))
  )
    await enqueueOperatorPing({ kind: "install", workspaceId: row.id });
  return row.id;
}

// How recently a workspace counts as made by this ensureWorkspace call, for its install ping.
const NEW_WORKSPACE_MS = 10 * 60 * 1000;

/** The workspace of an installation, or null when there's none (an install we never recorded). */
export async function workspaceIdForInstallation(db: Db, installationId: number) {
  const [row] = await db
    .select({ id: schema.workspace.id })
    .from(schema.workspace)
    .where(eq(schema.workspace.installationId, installationId))
    .limit(1);
  return row?.id ?? null;
}

/**
 * An installation's row and its workspace's id, in one query, for code that needs both. A workspace
 * can't outlive its installation (workspace.installation_id cascades), so a missing installation
 * means no workspace either.
 */
export async function findInstallationAndWorkspace(
  db: Db,
  installationId: number,
): Promise<InstallationLookup> {
  const [row] = await db
    .select({ installation: schema.githubInstallation, workspaceId: schema.workspace.id })
    .from(schema.githubInstallation)
    .leftJoin(schema.workspace, eq(schema.workspace.installationId, schema.githubInstallation.id))
    .where(eq(schema.githubInstallation.id, installationId))
    .limit(1);
  return { installation: row?.installation ?? null, workspaceId: row?.workspaceId ?? null };
}

export type InstallationLookup = {
  installation: typeof schema.githubInstallation.$inferSelect | null;
  workspaceId: string | null;
};

// How long an isolate reuses which workspace an installation belongs to.
const WORKSPACE_CACHE_MS = 60_000;
const recentLookups = new Recent<number, InstallationLookup>(10_000);

/**
 * findInstallationAndWorkspace, reused for a minute per isolate, for webhooks: a large matrix sends
 * thousands at once, all from one installation, and D1 runs one query at a time. An installation
 * loses its workspace only once the App is gone from it, when its last jobs still belong with its
 * history. Once the installation is deleted too, writing a job fails on its foreign key, and the
 * retry passes `fresh`. The rest of the row (permissions, account name) can be a minute old. A missing installation or workspace isn't reused, since it may be about
 * to arrive.
 */
export function recentInstallationAndWorkspace(
  db: Db,
  installationId: number,
  { fresh = false } = {},
): Promise<InstallationLookup> {
  return recentLookups.get(
    installationId,
    fresh ? 0 : WORKSPACE_CACHE_MS,
    () => findInstallationAndWorkspace(db, installationId),
    (lookup) => lookup.workspaceId !== null,
  );
}

/** Forgets an uninstalled installation in this isolate, or every one, for tests. */
export function forgetRecentInstallations(installationId?: number) {
  if (installationId === undefined) recentLookups.clear();
  else recentLookups.forget(installationId);
}

export async function findInstallation(db: Db, installationId: number) {
  const [row] = await db
    .select()
    .from(schema.githubInstallation)
    .where(eq(schema.githubInstallation.id, installationId))
    .limit(1);
  return row ?? null;
}

// The user's GitHub user-to-server token from their sign-in, refreshed by Better Auth if the
// GitHub App issues expiring tokens. Null when there's no GitHub account or the refresh fails, in
// which case the user needs to sign in again. `onUnavailable` is called with that null when it was
// GitHub being unreachable or busy that stopped the renewal.
export async function userGitHubToken(
  auth: Auth,
  db: Db,
  userId: string,
  onUnavailable?: () => void,
) {
  const [account] = await db
    .select({ id: schema.account.id, refreshToken: schema.account.refreshToken })
    .from(schema.account)
    .where(and(eq(schema.account.userId, userId), eq(schema.account.providerId, "github")))
    .limit(1);
  if (!account) return null;
  let renewal = await currentGitHubToken(auth, account.id, userId);
  if (renewal.token || !account.refreshToken) return renewal.token;
  // A refresh token works once. When a dashboard page sends several requests at once after the
  // token ran out (or the installation-tasks queue renews it too), GitHub renews it for the first
  // and answers the rest bad_refresh_token. Those wait for the first one's tokens to reach D1 and
  // use them, instead of reading as signed out (which ends the session, see
  // requireCurrentMemberships).
  for (const delay of RENEWED_ELSEWHERE_WAIT_MS) {
    await new Promise((resolve) => setTimeout(resolve, delay));
    const [row] = await db
      .select({ refreshToken: schema.account.refreshToken })
      .from(schema.account)
      .where(eq(schema.account.id, account.id))
      .limit(1);
    if (row?.refreshToken !== account.refreshToken) {
      if (!row?.refreshToken) return null;
      renewal = await currentGitHubToken(auth, account.id, userId);
      break;
    }
  }
  if (renewal.unavailable) onUnavailable?.();
  return renewal.token;
}

// How long, in steps, a refused renewal waits for another request's renewal to land.
const RENEWED_ELSEWHERE_WAIT_MS = [250, 750, 1500];

async function currentGitHubToken(auth: Auth, accountId: string, userId: string) {
  let unavailable = false;
  try {
    const { accessToken, accessTokenExpiresAt } = await renewingAccount(
      accountId,
      () => auth.api.getAccessToken({ body: { accountId, userId } }),
      () => (unavailable = true),
    );
    // Still expired means the renewal didn't happen (src/github/user-tokens.ts): GitHub would
    // only answer 401. A forgotten token comes back empty.
    if (!accessToken || isExpired(accessTokenExpiresAt)) return { token: null, unavailable };
    return { token: accessToken, unavailable };
  } catch {
    return { token: null, unavailable };
  }
}

export async function isWorkspaceMember(db: Db, workspaceId: string, userId: string) {
  const [row] = await db
    .select({ role: schema.workspaceMember.role })
    .from(schema.workspaceMember)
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
 * Where an installation's one-job runner for `repo` registers (see runnerScope). An installation
 * RelayRunner hasn't recorded is treated as an org, as every installation was before personal
 * accounts.
 */
export async function installationRunnerScope(db: Db, installationId: number, repo: string) {
  const [row] = await db
    .select({ accountType: schema.githubInstallation.accountType })
    .from(schema.githubInstallation)
    .where(eq(schema.githubInstallation.id, installationId))
    .limit(1);
  return runnerScope(row?.accountType, repo);
}

/** The GitHub account a workspace is installed on. */
export async function workspaceLogin(db: Db, workspaceId: string): Promise<string | null> {
  const [row] = await db
    .select({ login: schema.githubInstallation.accountLogin })
    .from(schema.workspace)
    .innerJoin(
      schema.githubInstallation,
      eq(schema.githubInstallation.id, schema.workspace.installationId),
    )
    .where(eq(schema.workspace.id, workspaceId))
    .limit(1);
  return row?.login ?? null;
}
