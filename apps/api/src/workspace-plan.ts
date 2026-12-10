// The plan each workspace is on (the workspace_plan table). The plans themselves and their limits
// are defined in @relayrunner/billing. A workspace with no row, or whose plan has ended, is on free.
import { isPlanId, type PlanId } from "@relayrunner/billing";
import { eq } from "drizzle-orm";
import { isMissingTable, schema, type Db } from "./db/index.ts";

const table = schema.workspacePlan;

export interface WorkspacePlan {
  plan: PlanId;
  /** When the plan ends, or null if it doesn't. Always null on free. */
  endsAt: Date | null;
}

const FREE: WorkspacePlan = { plan: "free", endsAt: null };

/** The plan the workspace is on at `now`. Reads as free until the table's migration has run. */
export async function workspacePlan(
  db: Db,
  workspaceId: string,
  now = Date.now(),
): Promise<WorkspacePlan> {
  try {
    const [row] = await db
      .select({ plan: table.plan, endsAt: table.endsAt })
      .from(table)
      .where(eq(table.workspaceId, workspaceId))
      .limit(1);
    if (!row || !isPlanId(row.plan)) return FREE;
    if (row.endsAt && row.endsAt.getTime() <= now) return FREE;
    return { plan: row.plan, endsAt: row.endsAt };
  } catch (error) {
    if (isMissingTable(error)) return FREE;
    throw error;
  }
}

/** An operator's change: puts the workspace on `plan`, or back on free. */
export async function setWorkspacePlan(
  db: Db,
  workspaceId: string,
  change: { plan: PlanId; endsAt: Date | null; operatorId: string; reason: string | null },
) {
  if (change.plan === "free") {
    await db.delete(table).where(eq(table.workspaceId, workspaceId));
    return;
  }
  const row = { workspaceId, source: "operator" as const, updatedAt: new Date(), ...change };
  await db.insert(table).values(row).onConflictDoUpdate({ target: table.workspaceId, set: row });
}
