// The plan each workspace is on (the workspace_plan table). The plans themselves and their limits
// are defined in @relayrunner/billing. A workspace with no row, or whose plan has ended, is on free.
import type { PlanTrial } from "@relayrunner/api-types";
import { isPlanId, type PlanId, PLANS } from "@relayrunner/billing";
import { eq } from "drizzle-orm";
import { isMissingTable, schema, type Db } from "./db/index.ts";
import { billingState } from "./stripe-customer.ts";

const table = schema.workspacePlan;

export interface WorkspacePlan {
  plan: PlanId;
  /**
   * When the plan ends, or null if it doesn't. Always null on free. For a subscription it's when the
   * plan lapses if no renewal arrives, a few days past the paid period.
   */
  endsAt: Date | null;
  /** Whether a Stripe subscription set the plan. */
  subscribed: boolean;
}

/** The `reason` on rows a Stripe subscription wrote, so ending it never clears an operator's plan. */
export const STRIPE_REASON = "stripe";

const FREE: WorkspacePlan = { plan: "free", endsAt: null, subscribed: false };

/** The plan a workspace_plan row puts the workspace on at `now`: free without one, or once it ended. */
export function activePlan(
  row: { plan: string | null; endsAt: Date | null; reason: string | null } | undefined,
  now: number,
): WorkspacePlan {
  if (!row || !isPlanId(row.plan)) return FREE;
  if (row.endsAt && row.endsAt.getTime() <= now) return FREE;
  return { plan: row.plan, endsAt: row.endsAt, subscribed: row.reason === STRIPE_REASON };
}

/** When the trial an operator gave the workspace ends, or null when it isn't on one. */
export const trialEndsAt = (plan: WorkspacePlan) => (plan.subscribed ? null : plan.endsAt);

/** The trial the workspace is on, for the dashboard to say so. Null once it subscribes. */
export async function workspaceTrial(db: Db, workspaceId: string): Promise<PlanTrial | null> {
  const plan = await workspacePlan(db, workspaceId);
  const endsAt = trialEndsAt(plan);
  if (!endsAt || (await billingState(db, workspaceId)).subscribed) return null;
  return { plan: PLANS[plan.plan].name, endsAt: endsAt.toISOString() };
}

/** The plan the workspace is on at `now`. Reads as free until the table's migration has run. */
export async function workspacePlan(
  db: Db,
  workspaceId: string,
  now = Date.now(),
): Promise<WorkspacePlan> {
  try {
    const [row] = await db
      .select({ plan: table.plan, endsAt: table.endsAt, reason: table.reason })
      .from(table)
      .where(eq(table.workspaceId, workspaceId))
      .limit(1);
    return activePlan(row, now);
  } catch (error) {
    if (isMissingTable(error)) return FREE;
    throw error;
  }
}

/**
 * Puts the workspace on `plan`, or back on free; free never ends. An operator's change carries their
 * id; a Stripe subscription's has none.
 */
export async function setWorkspacePlan(
  db: Db,
  workspaceId: string,
  change: { plan: PlanId; endsAt: Date | null; operatorId: string | null; reason: string | null },
) {
  if (change.plan === "free") {
    await db.delete(table).where(eq(table.workspaceId, workspaceId));
    return;
  }
  const row = { workspaceId, updatedAt: new Date(), ...change };
  await db.insert(table).values(row).onConflictDoUpdate({ target: table.workspaceId, set: row });
}
