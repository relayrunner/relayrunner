import { and, eq, inArray, isNull, lte, sql } from "drizzle-orm";
import { type Db, isMissingTable, schema } from "../db/index.ts";
import type { Env } from "../env.ts";
import { HOLD_MS } from "../routing/running-limits.ts";
import { poolStatusWindow } from "./status.ts";

const pool = schema.runnerPool;
const hold = schema.runnerPoolHold;

export interface PoolRoute {
  workspaceId: string;
  poolId: string;
  routeId: string;
}

export interface PoolRun {
  installationId: number;
  repositoryId: number;
  runId: number;
  runAttempt: number;
}

export type PoolReservation = PoolRoute & PoolRun & { runnerGroupId: number };

function inPool(db: Db, workspaceId: string, poolId: string) {
  const owned = db
    .select({ id: pool.id })
    .from(pool)
    .where(and(eq(pool.workspaceId, workspaceId), isNull(pool.linkGeneration)));
  return and(eq(hold.poolId, poolId), inArray(hold.poolId, owned));
}

// Correlated with runner_pool in both the management list and the reservation query.
export function activeHoldCount(now: number) {
  return sql<number>`(select count(*) from ${hold}
    where pool_id = runner_pool.id and expires_at > ${now})`.mapWith(Number);
}

// A connector reports aggregate assignments. Until a hold expires or the run ends,
// count it even if the connector may already have counted the job.
export async function reservePool(db: Db, input: PoolReservation): Promise<boolean> {
  const {
    workspaceId,
    installationId,
    poolId,
    runnerGroupId,
    repositoryId,
    routeId,
    runId,
    runAttempt,
  } = input;
  try {
    // Cleanup has no bearing on the count. Expired rows never take a slot.
    await db
      .delete(hold)
      .where(and(inPool(db, workspaceId, poolId), lte(hold.expiresAt, new Date(Date.now()))));

    // The selection and insert share a statement so concurrent picks cannot both
    // take the last slot. A retry can return its own hold without renewing it.
    const now = Date.now();
    const { cutoff, latest } = poolStatusWindow(now);
    const rows = await db.all(sql`
      insert into ${hold} (pool_id, route_id, run_id, run_attempt, expires_at)
      select runner_pool.id, ${routeId}, ${runId}, ${runAttempt}, ${now + HOLD_MS}
      from ${pool}
      join workspace w on w.id = runner_pool.workspace_id
      join github_installation i on i.id = w.installation_id
      join github_repository r on r.id = runner_pool.repository_id and r.installation_id = i.id
      where runner_pool.id = ${poolId} and w.id = ${workspaceId}
        and runner_pool.link_generation is null
        and runner_group_id = ${runnerGroupId} and runner_pool.repository_id = ${repositoryId}
        and i.id = ${installationId} and i.account_type = 'Organization'
        and i.suspended_at is null and i.uninstalled_at is null
        and r.private and r.removed_at is null
        and status = 'ready' and observed_at <= ${latest}
        and coalesce(sampled_at, observed_at) > ${cutoff}
        and coalesce(sampled_at, observed_at) <= observed_at
        and (
          (case when slots < reported_slots then slots else reported_slots end)
            > assigned + ${activeHoldCount(now)}
          or exists (select 1 from ${hold}
            where pool_id = runner_pool.id and route_id = ${routeId} and expires_at > ${now})
        )
      on conflict (pool_id, route_id) do update set expires_at = runner_pool_hold.expires_at
        where runner_pool_hold.run_id = excluded.run_id
          and runner_pool_hold.run_attempt = excluded.run_attempt
          and runner_pool_hold.expires_at > ${now}
      returning route_id`);
    return rows.length !== 0;
  } catch (error) {
    if (isMissingTable(error)) return false;
    throw error;
  }
}

export async function releasePool(
  db: Db,
  input: PoolRoute,
  links?: Env["RUNNER_POOL_LINK"],
): Promise<void> {
  const { workspaceId, poolId, routeId } = input;
  const [registered] = await db
    .select({ generation: pool.linkGeneration })
    .from(pool)
    .where(and(eq(pool.workspaceId, workspaceId), eq(pool.id, poolId)))
    .catch(beforeMigration);
  if (!registered) return;
  if (registered.generation !== null) {
    if (!links) throw new Error("RunnerPoolLink is unavailable");
    await links.getByName(poolId).release(input);
    return;
  }
  await db
    .delete(hold)
    .where(and(inPool(db, workspaceId, poolId), eq(hold.routeId, routeId)))
    .catch(beforeMigration);
}

export async function releasePoolRun(
  db: Db,
  input: PoolRun,
  links?: Env["RUNNER_POOL_LINK"],
): Promise<void> {
  const { installationId, repositoryId, runId, runAttempt } = input;
  const workspace = schema.workspace;
  const matches = and(
    eq(workspace.installationId, installationId),
    eq(pool.repositoryId, repositoryId),
  );
  const registered = await db
    .select({ id: pool.id, generation: pool.linkGeneration })
    .from(pool)
    .innerJoin(workspace, eq(workspace.id, pool.workspaceId))
    .where(matches)
    .catch(beforeMigration);
  if (registered.some(({ generation }) => generation === null)) {
    const sqlPools = db
      .select({ id: pool.id })
      .from(pool)
      .innerJoin(workspace, eq(workspace.id, pool.workspaceId))
      .where(and(matches, isNull(pool.linkGeneration)));
    await db
      .delete(hold)
      .where(
        and(eq(hold.runId, runId), eq(hold.runAttempt, runAttempt), inArray(hold.poolId, sqlPools)),
      )
      .catch(beforeMigration);
  }
  const linked = registered.filter(({ generation }) => generation !== null);
  if (!linked.length) return;
  if (!links) throw new Error("RunnerPoolLink is unavailable");
  await Promise.all(linked.map(({ id }) => links.getByName(id).releaseRun(input)));
}

// A terminal event can arrive before the migration has run.
function beforeMigration(error: unknown): never[] {
  if (!isMissingTable(error)) throw error;
  return [];
}
