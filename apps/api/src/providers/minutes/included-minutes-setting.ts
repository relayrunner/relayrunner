// The included Actions minutes a workspace set for its GitHub account in Settings › GitHub. GitHub's
// API names the plan and never how many minutes come with it, so the plan's usual number
// (PLAN_QUOTA_MINUTES) is wrong for a custom deal, or once GitHub changes its amounts.
import { eq } from "drizzle-orm";
import { MAX_INCLUDED_MINUTES } from "@relayrunner/api-types";
import { type Db, isMissingTable, schema } from "../../db/index.ts";

/**
 * The minutes an installation's workspace set, and the plan it set them for. Null when it uses the
 * plan's usual number. They only count while the account is on that plan: ownMinutes checks.
 */
export async function includedMinutesRow(db: Db, installationId: number) {
  try {
    const [row] = await db
      .select({ minutes: schema.includedMinutes.minutes, plan: schema.includedMinutes.plan })
      .from(schema.includedMinutes)
      .where(eq(schema.includedMinutes.installationId, installationId));
    return row ?? null;
  } catch (error) {
    // Routing reads this on every job, and can deploy before the migration.
    if (isMissingTable(error)) return null;
    throw error;
  }
}

const ENTERPRISE_KEY = "enterprise:";

/** The plan a number is saved for when it's an enterprise's shared minutes. */
export const enterpriseQuotaPlan = (accountId: number) => `${ENTERPRISE_KEY}${accountId}`;

/**
 * The plan a number is saved for on an account outside an enterprise. GitHub sometimes leaves the
 * plan out: that doesn't say it changed, so a number already saved keeps counting.
 */
export const accountQuotaPlan = (plan: string | null | undefined, row: { plan: string } | null) =>
  plan ?? (row && !row.plan.startsWith(ENTERPRISE_KEY) ? row.plan : "unknown");

/** The row's minutes, while the account is on the plan they were set for. */
export const ownMinutes = (row: { minutes: number; plan: string } | null, plan: string | null) =>
  row && row.plan === plan ? row.minutes : null;

/**
 * Deletes a number set for a plan the account has left, so it can't come back unseen if the account
 * returns to that plan. `inEnterprise`: the account's plan is an enterprise's, whose number stays.
 */
export async function dropOldIncludedMinutes(
  db: Db,
  installationId: number,
  plan: string,
  inEnterprise: boolean,
) {
  const row = await includedMinutesRow(db, installationId);
  if (!row || (inEnterprise ? row.plan.startsWith(ENTERPRISE_KEY) : row.plan === plan)) return;
  await setIncludedMinutes(db, installationId, plan, null);
}

/** Whether a request's minutes can be saved. 0 can't: a limit with no minutes to judge never applies. */
export const isIncludedMinutes = (value: unknown): value is number =>
  Number.isInteger(value) && (value as number) >= 1 && (value as number) <= MAX_INCLUDED_MINUTES;

/** Sets the account's included minutes on `plan`, or goes back to the plan's usual number. */
export async function setIncludedMinutes(
  db: Db,
  installationId: number,
  plan: string,
  minutes: number | null,
) {
  const table = schema.includedMinutes;
  if (minutes === null) {
    await db.delete(table).where(eq(table.installationId, installationId));
    return;
  }
  await db
    .insert(table)
    .values({ installationId, plan, minutes })
    .onConflictDoUpdate({ target: table.installationId, set: { plan, minutes } });
}
