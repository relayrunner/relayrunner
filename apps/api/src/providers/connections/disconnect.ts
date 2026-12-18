// Disconnecting a provider from a workspace: its steps leave every runner order (the workspace's,
// repos' own and named ones), auto jobs set to try it first go back to the order as it is, and the token or
// sign-in RelayRunner keeps for it is deleted. Past jobs, reports and the usage its connection
// synced stay, so History, Usage and the provider's page still count them.
//
// Its GitHub App stays installed: only GitHub can remove that, and until then a job that names its
// labels in `runs-on` directly, without a relay, still runs there.
import type { ProviderDisconnect } from "@relayrunner/api-types";
import { isBillingProvider } from "@relayrunner/providers";
import {
  type DisconnectableKey,
  type RunnerOrder,
  readRunnerOrder,
} from "@relayrunner/runner-order";
import { and, eq, like, or } from "drizzle-orm";
import { type Db, isMissingTable, schema } from "../../db/index.ts";
import type { Env } from "../../env.ts";
import { revokeSignInKey } from "./groundbox-oauth.ts";
import { hasModalConnection } from "./modal-connection.ts";
import { deleteToken, hasProviderConnection } from "./provider-connections.ts";

/** A saved order: the workspace's (repositoryId and name null), a repo's own, or a named one. */
interface SavedOrder {
  repositoryId: number | null;
  repository: string | null;
  name: string | null;
  order: RunnerOrder;
}

/**
 * The workspace's saved order, repos' own and its named ones. A default order names no cloud, so
 * it's left out.
 */
export async function savedOrders(db: Db, workspaceId: string): Promise<SavedOrder[]> {
  const own = schema.repoRunnerOrder;
  const named = schema.namedRunnerOrder;
  const [[workspace], repos, names] = await Promise.all([
    db
      .select({ stored: schema.workspace.runnerOrder })
      .from(schema.workspace)
      .where(eq(schema.workspace.id, workspaceId))
      .limit(1),
    db
      .select({
        repositoryId: own.repositoryId,
        repository: own.repository,
        stored: own.runnerOrder,
      })
      .from(own)
      .where(eq(own.workspaceId, workspaceId))
      .orderBy(own.repository),
    db
      .select({ name: named.name, stored: named.runnerOrder })
      .from(named)
      .where(eq(named.workspaceId, workspaceId))
      .orderBy(named.name)
      // Until its migration has run, no workspace has a named order.
      .catch((error: unknown) => {
        if (isMissingTable(error)) return [];
        throw error;
      }),
  ]);
  return [
    ...(workspace?.stored
      ? [{ repositoryId: null, repository: null, name: null, stored: workspace.stored }]
      : []),
    ...repos.map((repo) => ({ ...repo, name: null })),
    ...names.map(({ name, stored }) => ({ repositoryId: null, repository: null, name, stored })),
  ].map(({ repositoryId, repository, name, stored }) => ({
    repositoryId,
    repository,
    name,
    order: readRunnerOrder(stored),
  }));
}

const hasAccount = (db: Db, workspaceId: string, provider: DisconnectableKey) =>
  provider === "modal"
    ? hasModalConnection(db, workspaceId)
    : isBillingProvider(provider)
      ? hasProviderConnection(db, workspaceId, provider)
      : Promise.resolve(false);

/**
 * What disconnecting `provider` would change (`plan`), and each order it's in rewritten without
 * its steps (`changes`, for disconnect).
 */
export async function planDisconnect(db: Db, workspaceId: string, provider: DisconnectableKey) {
  const jobs = schema.autoJob;
  const [orders, autoJobs, account] = await Promise.all([
    savedOrders(db, workspaceId),
    // Only the jobs that try it first or whose relay names it.
    db
      .select({
        repository: jobs.repository,
        workflow: jobs.workflow,
        job: jobs.relayJob,
        first: jobs.first,
        pinned: jobs.pinned,
      })
      .from(jobs)
      .where(
        and(
          eq(jobs.workspaceId, workspaceId),
          or(eq(jobs.first, provider), like(jobs.pinned, `%"${provider}"%`)),
        ),
      )
      .orderBy(jobs.repository, jobs.workflowPath, jobs.relayJob),
    hasAccount(db, workspaceId, provider),
  ]);
  const changes = orders.flatMap((saved) => {
    const steps = saved.order.steps.filter((step) => step.key !== provider);
    const removed = saved.order.steps.length - steps.length;
    return removed ? [{ ...saved, order: { ...saved.order, steps }, removed }] : [];
  });
  const plan: ProviderDisconnect = {
    provider,
    orders: changes.map(({ repository, name, order, removed }) => ({
      repository,
      ...(name && { name }),
      steps: removed,
      lastOn: !order.steps.some((step) => !step.skipped),
    })),
    firstJobs: autoJobs.filter((job) => job.first === provider).length,
    pinnedJobs: autoJobs.flatMap(({ repository, workflow, job, pinned }) =>
      pinned?.includes(provider)
        ? [{ repository, workflow, job, only: pinned.every((key) => key === provider) }]
        : [],
    ),
    account,
  };
  return { plan, changes };
}

/**
 * Disconnects `provider` and answers what changed (`done`), or changes nothing while it's the last
 * step turned on in an order, which would be left with nothing to route to.
 */
export async function disconnect(
  env: Env,
  db: Db,
  workspaceId: string,
  provider: DisconnectableKey,
  userId: string,
) {
  const { plan, changes } = await planDisconnect(db, workspaceId, provider);
  if (plan.orders.some((order) => order.lastOn)) return { plan, done: false };

  // A key "Connect with Groundbox" made ends at Groundbox too; a pasted one is left alone. It's
  // read from the saved token, so this comes before the token goes.
  if (provider === "groundbox" && plan.account) await revokeSignInKey(env, db, workspaceId);

  const now = new Date();
  const own = schema.repoRunnerOrder;
  const named = schema.namedRunnerOrder;
  const jobs = schema.autoJob;
  const orderWrites = changes.map(({ repositoryId, name, order }) =>
    name !== null
      ? db
          .update(named)
          .set({ runnerOrder: JSON.stringify(order), updatedBy: userId, updatedAt: now })
          .where(and(eq(named.workspaceId, workspaceId), eq(named.name, name)))
      : repositoryId === null
        ? db
            .update(schema.workspace)
            .set({ runnerOrder: JSON.stringify(order) })
            .where(eq(schema.workspace.id, workspaceId))
        : db
            .update(own)
            .set({ runnerOrder: JSON.stringify(order), updatedBy: userId, updatedAt: now })
            .where(and(eq(own.workspaceId, workspaceId), eq(own.repositoryId, repositoryId))),
  );
  const tokenWrites =
    provider === "modal"
      ? [
          db
            .delete(schema.modalConnection)
            .where(eq(schema.modalConnection.workspaceId, workspaceId)),
        ]
      : isBillingProvider(provider)
        ? [deleteToken(db, workspaceId, provider)]
        : [];
  // One D1 batch, which runs as a transaction.
  await db.batch([
    db
      .update(jobs)
      .set({ first: null, updatedBy: userId, updatedAt: now })
      .where(and(eq(jobs.workspaceId, workspaceId), eq(jobs.first, provider))),
    ...orderWrites,
    ...tokenWrites,
  ]);
  return { plan, done: true };
}
