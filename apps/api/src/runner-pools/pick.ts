import { and, eq, isNull } from "drizzle-orm";
import { type Db, schema } from "../db/index.ts";
import type { PickedJob } from "../durable-objects/router.ts";
import type { Env } from "../env.ts";
import { appInstallationToken, type InstallationCredentials } from "../github/github-app.ts";
import { getOrgRunnerGroup, listRunnerGroupRepositoryIds } from "../github/runners-api.ts";
import { withTimeLimit } from "../time-limit.ts";
import { poolLabel } from "./label.ts";
import { activeHoldCount, reservePool, type PoolReservation } from "./reservations.ts";
import { presentLinkedPool, presentPool } from "./store.ts";

// Recheck the same scope after the GitHub request when reserving inside RunnerPoolLink.
export async function eligiblePool(
  db: Db,
  input: Pick<PoolReservation, "workspaceId" | "installationId" | "repositoryId" | "poolId">,
) {
  const { workspaceId, installationId, repositoryId, poolId } = input;
  const {
    runnerPool: pool,
    workspace,
    githubInstallation: installation,
    githubRepository: repo,
  } = schema;
  const [target] = await db
    .select({
      pool,
      held: activeHoldCount(Date.now()),
      org: installation.accountLogin,
      fullName: repo.fullName,
    })
    .from(pool)
    .innerJoin(workspace, eq(workspace.id, pool.workspaceId))
    .innerJoin(installation, eq(installation.id, workspace.installationId))
    .innerJoin(repo, and(eq(repo.installationId, installation.id), eq(repo.id, pool.repositoryId)))
    .where(
      and(
        eq(pool.id, poolId),
        eq(pool.workspaceId, workspaceId),
        eq(pool.repositoryId, repositoryId),
        eq(installation.id, installationId),
        eq(installation.accountType, "Organization"),
        isNull(installation.suspendedAt),
        isNull(installation.uninstalledAt),
        isNull(repo.removedAt),
        eq(repo.private, true),
      ),
    );
  return target;
}

// A pool has no permanent GitHub runner to look up at zero. The owner binds the generated
// label to a scale set in the specified group. Check that group's access on every pick.
export async function pickRunnerPool(
  db: Db,
  env: InstallationCredentials & Pick<Env, "RUNNER_POOL_LINK">,
  job: PickedJob,
  poolId: string,
  routeId: string,
): Promise<string | null> {
  if (!job.private || job.batch || job.cpus !== undefined || job.platform !== undefined)
    return null;
  const { workspaceId, repositoryId, installationId, runId } = job;
  const target = await eligiblePool(db, { workspaceId, installationId, repositoryId, poolId });
  if (!target || target.fullName.toLowerCase() !== job.repo.toLowerCase()) return null;
  const { runnerGroupId, linkGeneration } = target.pool;
  if (!runnerGroupId) return null;
  const linked =
    linkGeneration === null
      ? null
      : { link: env.RUNNER_POOL_LINK.getByName(poolId), generation: linkGeneration };
  if (linked) {
    const snapshot = await linked.link.status(linked.generation);
    if (!presentLinkedPool(target.pool, Date.now(), snapshot).available) return null;
  } else if (!presentPool(target.pool, Date.now(), target.held).available) return null;

  const allowed = await withTimeLimit(5000, "Runner group access", async () => {
    const token = await appInstallationToken(env, installationId);
    const group = await getOrgRunnerGroup(token, target.org, runnerGroupId, {
      requirePolicy: true,
    });
    if (
      group.id !== runnerGroupId ||
      group.visibility !== "selected" ||
      group.allowsPublicRepositories ||
      group.restrictedToWorkflows
    )
      return false;
    const repositories = await listRunnerGroupRepositoryIds(token, target.org, runnerGroupId);
    return repositories.includes(repositoryId);
  });
  if (!allowed) return null;

  // Capacity and repository access may have changed during the GitHub read.
  // Only the pool's own coordinator can grant a slot.
  const reservation: PoolReservation = {
    workspaceId,
    installationId,
    repositoryId,
    runnerGroupId,
    poolId,
    routeId,
    runId,
    runAttempt: job.runAttempt ?? 1,
  };
  const reserved = linked
    ? await linked.link.reserve(linked.generation, reservation)
    : await reservePool(db, reservation);
  return reserved ? poolLabel(poolId) : null;
}
