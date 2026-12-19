// The minutes a provider's plan includes each month before it bills, for the Overview page's spend.
// GitHub includes 2,000 or 3,000 minutes a month by plan, and Blacksmith 3,000. A job those minutes
// covered cost the workspace nothing, so the Overview counts them in the order the jobs ran and
// takes what they covered off each job's list price.
//
// Both providers' months are the UTC calendar month (cycleStart). The count only sees the jobs of
// the installation the Overview reads, so a Blacksmith account several GitHub orgs share uses its
// minutes faster than this count does.
import { BLACKSMITH_FREE_MINUTES } from "@relayrunner/runner-order";
import { eq } from "drizzle-orm";
import { type Db, schema } from "../db/index.ts";
import {
  cycleStart,
  LINUX_MINUTE_USD,
  PLAN_QUOTA_MINUTES,
} from "../providers/minutes/actions-billing.ts";
import { VCPUS_PER_FREE_MINUTE } from "../providers/minutes/blacksmith-minutes.ts";

/** The providers whose included minutes the Overview counts. */
export type IncludedProvider = "github" | "blacksmith";

/** Each provider's included minutes a month. A provider left out has none the Overview knows of. */
export type Allowances = Partial<Record<IncludedProvider, number>>;

/**
 * The installation's included minutes: GitHub's by the plan its billing read last found (none for
 * an enterprise's or an unknown plan), and Blacksmith's pay-as-you-go 3,000.
 */
export async function loadAllowances(db: Db, installationId: number): Promise<Allowances> {
  const [billing] = await db
    .select({ plan: schema.actionsBilling.plan })
    .from(schema.actionsBilling)
    .where(eq(schema.actionsBilling.installationId, installationId));
  const github = billing?.plan ? PLAN_QUOTA_MINUTES[billing.plan] : undefined;
  return { blacksmith: BLACKSMITH_FREE_MINUTES, ...(github ? { github } : {}) };
}

/**
 * The included minutes a GitHub job used: GitHub counts them in Linux 2-core minutes, so a job
 * uses them in proportion to its price, and a macOS minute uses about ten. Only standard runners
 * use them; a larger runner is billed from its first minute.
 */
export const githubIncludedMinutes = (cost: number, standard: boolean) =>
  standard ? cost / LINUX_MINUTE_USD : 0;

/** The included minutes a Blacksmith job used: Blacksmith counts them in 2-vCPU minutes. */
export const blacksmithIncludedMinutes = (minutes: number, vcpus: number | undefined) =>
  (minutes * (vcpus ?? VCPUS_PER_FREE_MINUTE)) / VCPUS_PER_FREE_MINUTE;

/**
 * A running count of each provider's included minutes, month by month. Give it jobs oldest first:
 * for each, it returns the share of the job (0 to 1) that the month's included minutes still
 * covered, and counts the job's minutes as used.
 */
export function includedLedger(allowances: Allowances) {
  const used = new Map<string, number>();
  return (provider: string, at: number, minutes: number) => {
    const quota = allowances[provider as IncludedProvider];
    if (!quota || minutes <= 0) return 0;
    const key = `${provider}:${cycleStart(new Date(at)).getTime()}`;
    const before = used.get(key) ?? 0;
    used.set(key, before + minutes);
    return Math.min(minutes, Math.max(0, quota - before)) / minutes;
  };
}
