// An operator's switch that takes one workspace off its runner order (workspace_routing_pause), set
// from the operator MCP server (operator/ops-actions.ts). While it's on, the Router sends each job
// to its GitHub-hosted label (pausedRoute in routing/routing.ts).
import { eq } from "drizzle-orm";
import { isMissingTable, schema, type Db } from "../db/index.ts";

const table = schema.workspaceRoutingPause;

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
