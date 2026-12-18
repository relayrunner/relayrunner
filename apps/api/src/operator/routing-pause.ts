// An operator's switch that takes one workspace off its runner order (workspace_routing_pause), set
// from the operator MCP server (operator/ops-actions.ts). While it's on, the Router's new picks walk
// an order of only GitHub-hosted (routingOrder). Re-runs of jobs that ran on a machine keep their
// machine: their label is the machine's route, which nothing else can take.
import type { RunnerOrder } from "@relayrunner/runner-order";
import { eq } from "drizzle-orm";
import { isMissingTable, schema, type Db } from "../db/index.ts";
import { jobRunnerOrder } from "../routing/runner-orders.ts";

const table = schema.workspaceRoutingPause;

const PAUSED_ORDER: RunnerOrder = { steps: [{ key: "github" }] };

/** Why a relay failed while its workspace's routing was paused, ahead of the walk's own reason. */
export const ROUTING_PAUSED_TEXT =
  "An operator paused routing for this workspace, so only a GitHub-hosted runner can take its jobs.";

/**
 * The order a new pick walks: the router config's, repository's or workspace's (jobRunnerOrder), or only
 * GitHub-hosted, with no limits, while the workspace's routing is paused. `{ missing }` when the
 * relay asked for a router config the workspace doesn't have, paused or not.
 */
export async function routingOrder(
  db: Db,
  workspaceId: string,
  repositoryId: number,
  name?: string,
) {
  const [resolved, paused] = await Promise.all([
    jobRunnerOrder(db, workspaceId, repositoryId, name),
    routingPaused(db, workspaceId),
  ]);
  return paused && !("missing" in resolved)
    ? { ...resolved, order: PAUSED_ORDER, paused: true as const }
    : resolved;
}

/** The workspace's pause, or null. Null too until the table's migration has run. */
export async function routingPaused(db: Db, workspaceId: string) {
  try {
    const [row] = await db.select().from(table).where(eq(table.workspaceId, workspaceId)).limit(1);
    return row ?? null;
  } catch (error) {
    if (isMissingTable(error)) return null;
    throw error;
  }
}

export async function setRoutingPaused(
  db: Db,
  workspaceId: string,
  pause: { operatorId: string; reason: string | null } | null,
) {
  if (!pause) {
    await db.delete(table).where(eq(table.workspaceId, workspaceId));
    return;
  }
  const row = { workspaceId, ...pause, pausedAt: new Date() };
  await db.insert(table).values(row).onConflictDoUpdate({ target: table.workspaceId, set: row });
}
