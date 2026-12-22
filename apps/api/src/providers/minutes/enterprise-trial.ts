// Whether an org's enterprise is on a GitHub Enterprise Cloud trial. The paid plan's 50,000 included
// Actions minutes don't apply during one: it includes 3,000
// (https://docs.github.com/en/enterprise-cloud@latest/admin/overview/setting-up-a-trial-of-github-enterprise-cloud).
// Neither GitHub's REST nor GraphQL API says an enterprise is on a trial, and its billing report
// looks the same either way, so an owner or admin says so in Settings › GitHub.
import { and, eq, gt } from "drizzle-orm";
import { type Db, isMissingTable, schema } from "../../db/index.ts";
import { DAY_MS } from "../../time.ts";

/** Included Actions minutes during a GitHub Enterprise Cloud trial. */
export const ENTERPRISE_TRIAL_QUOTA_MINUTES = 3000;

// How long GitHub's trial lasts. Counted from when it's turned on here, so it always outlasts the
// trial, and an org that then buys the plan isn't held to the trial's minutes for good.
const TRIAL_DAYS = 30;

/** When the org's trial stops counting, or null when it isn't on one. */
export async function enterpriseTrialEnd(db: Db, installationId: number, now = new Date()) {
  try {
    const [trial] = await db
      .select({ endsAt: schema.enterpriseTrial.endsAt })
      .from(schema.enterpriseTrial)
      .where(
        and(
          eq(schema.enterpriseTrial.installationId, installationId),
          gt(schema.enterpriseTrial.endsAt, now),
        ),
      );
    return trial?.endsAt ?? null;
  } catch (error) {
    // Routing reads this on every job of an enterprise's org, and can deploy before the migration.
    if (isMissingTable(error)) return null;
    throw error;
  }
}

/** Starts or ends the org's trial, and returns when it stops counting. */
export async function setEnterpriseTrial(
  db: Db,
  installationId: number,
  enabled: boolean,
  now = new Date(),
) {
  const trial = schema.enterpriseTrial;
  if (!enabled) {
    await db.delete(trial).where(eq(trial.installationId, installationId));
    return null;
  }
  const endsAt = new Date(now.getTime() + TRIAL_DAYS * DAY_MS);
  await db
    .insert(trial)
    .values({ installationId, endsAt })
    .onConflictDoUpdate({ target: trial.installationId, set: { endsAt, updatedAt: now } });
  return endsAt;
}
