// Included minutes (schema.allowanceMonth): the part of a job's list price that a provider's free
// tier or plan allowance covers. Each GitHub account (installation) has a running total per UTC
// month and provider: what its jobs there were worth at list price (gross_micros), and what the
// allowance is worth (allowance_micros, null when RelayRunner doesn't know it). A finished
// Subscription or GitHub job takes what's left of the allowance, first come first served:
// included_micros is that share, and cost_micros what's left to pay. The two always add up to the
// job's list-price estimate.
//
// Allowances RelayRunner knows, in list-price micros (free minutes count 2-vCPU minutes, so one is
// worth the provider's 2-vCPU minute, as spend-minutes.ts counts them):
// - GitHub's standard runners: the account's plan quota (actions_billing.plan), at the Linux
//   2-core minute. Enterprise quotas are pooled across orgs, which one account's total can't judge,
//   so those, like an unknown plan, count as unknown. Larger runners are never covered: they
//   don't take a share at all (takesAllowance).
// - Blacksmith, Checklane and Jog: their free minutes (FREE_MINUTES).
// Everything else is unknown: nothing is covered and cost is the list price. Groundbox reports
// its own minutes, which its provider sync picks up later (REL-57) rather than a guess here.
//
// RelayRunner only sees jobs in repos the App is installed on, so a total can only fall behind and
// included can only come out high. Provider syncs check month totals where they exist.
import { FREE_MINUTES, isFreeMinutesProvider } from "@relayrunner/runner-order";
import { twoVcpuMinute } from "@relayrunner/providers";
import { eq } from "drizzle-orm";
import { type Db, schema } from "../db/index.ts";
import { monthOf } from "../providers/prices/provider-spend.ts";
import { LINUX_MINUTE_USD, PLAN_QUOTA_MINUTES } from "../providers/minutes/actions-billing.ts";
import { freeInPublicRepos } from "../reports/runner-rates.ts";
import { COST_BASIS, type JobCost, USAGE_TYPE } from "./job-cost.ts";

const MICROS = 1_000_000;

/** What `provider`'s allowance is worth this month for the account, or null when unknown. */
export async function allowanceMicros(
  db: Db,
  installationId: number,
  provider: string,
): Promise<number | null> {
  if (provider === "github") {
    const [row] = await db
      .select({ plan: schema.actionsBilling.plan })
      .from(schema.actionsBilling)
      .where(eq(schema.actionsBilling.installationId, installationId))
      .limit(1);
    const quota = row?.plan ? PLAN_QUOTA_MINUTES[row.plan] : undefined;
    return quota ? Math.round(quota * LINUX_MINUTE_USD * MICROS) : null;
  }
  if (isFreeMinutesProvider(provider) && provider !== "groundbox") {
    const perMinute = twoVcpuMinute(provider);
    return perMinute ? Math.round(FREE_MINUTES[provider] * perMinute * MICROS) : null;
  }
  return null;
}

// Only an estimated Subscription or GitHub cost that hasn't taken its share yet. The same guard
// on both statements makes a second run (a retried delivery) change nothing.
const UNALLOCATED = `id = ?1 and included_micros is null and cost_micros is not null
  and cost_basis = ${COST_BASIS.estimated}
  and usage_type in (${USAGE_TYPE.subscription}, ${USAGE_TYPE.github})`;

// Adds the job's list price to its month, and records what the allowance is worth now.
const COUNT_SQL = `
  insert into allowance_month (installation_id, month, provider, gross_micros, allowance_micros)
  select ?2, ?3, ?4, cost_micros, ?5 from job_timing where ${UNALLOCATED}
  on conflict (installation_id, month, provider) do update set
    gross_micros = gross_micros + excluded.gross_micros,
    allowance_micros = excluded.allowance_micros`;

// The job's share: what was left of the allowance before it, up to its own price. Every column on
// the right reads the row as it was, so cost_micros there is still the full price.
const SHARE = `(select min(job_timing.cost_micros, max(0,
    coalesce(a.allowance_micros, 0) - (a.gross_micros - job_timing.cost_micros)))
  from allowance_month a where a.installation_id = ?2 and a.month = ?3 and a.provider = ?4)`;
const SPLIT_SQL = `
  update job_timing set included_micros = ${SHARE}, cost_micros = cost_micros - ${SHARE}
  where ${UNALLOCATED}`;

/**
 * Whether a job's cost takes a share of an allowance: an estimated Subscription cost, or an
 * estimated GitHub cost on one of GitHub's standard runners (larger runners are never included).
 */
export const takesAllowance = (cost: JobCost, labels: string[], runnerGroupName: string | null) =>
  cost.costBasis === COST_BASIS.estimated &&
  cost.costMicros !== null &&
  (cost.usageType === USAGE_TYPE.subscription ||
    (cost.usageType === USAGE_TYPE.github &&
      cost.provider === "github" &&
      // The runners GitHub gives away in public repos are the ones its included minutes cover.
      freeInPublicRepos(labels, runnerGroupName)));

export interface AllocatedJob {
  jobId: number;
  installationId: number;
  provider: string;
  completedAt: Date;
}

/**
 * Splits a finished job's estimated cost into included and paid, in one D1 batch (a transaction):
 * add it to its month's total, then take its share. The month is the one it finished in, so a late
 * webhook lands in the right month. Does nothing for a job that isn't an estimated Subscription or
 * GitHub cost, or has already been split.
 */
export async function allocateIncluded(db: Db, job: AllocatedJob) {
  const allowance = await allowanceMicros(db, job.installationId, job.provider);
  const args = [
    job.jobId,
    job.installationId,
    monthOf(job.completedAt.getTime()).getTime(),
    job.provider,
    allowance,
  ];
  await db.$client.batch([
    db.$client.prepare(COUNT_SQL).bind(...args),
    db.$client.prepare(SPLIT_SQL).bind(...args.slice(0, 4)),
  ]);
}
