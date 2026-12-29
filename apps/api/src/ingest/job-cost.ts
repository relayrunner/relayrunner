// A finished job's cost, as job_timing stores it (schema.jobTiming's cost columns). Every job a
// runner ran gets one when its `completed` webhook is recorded (recordJobTiming in
// ./job-timings.ts): an estimate from the runner's price and the job's time. Later steps make it
// final from a better source (a Credits receipt, a provider's usage report) and never let an
// estimate overwrite one. The cost is always what the job cost the workspace: on Credits the sale
// at the lease's listed price, never what RelayRunner paid its supplier.
import {
  billableSeconds,
  leaseCostMicros,
  type PriceBook,
  providerOfEnvironment,
  sellMicros,
} from "@relayrunner/providers";
import { isLeaseProvider, sandboxOfLabels } from "@relayrunner/providers/sandbox";
import { eq } from "drizzle-orm";
import { type Db, schema } from "../db/index.ts";
import { isCatalogProvider } from "../providers/catalog/provider-catalog.ts";
import { environmentFor } from "../reports/environments.ts";
import { minuteRate } from "../reports/minute-rates.ts";
import { jobBilledMinutes } from "../reports/billed-minutes.ts";
import { freeInPublicRepos, runnerClass } from "../reports/runner-rates.ts";
import { usesRelayRunner } from "../routing/labels.ts";
import { labelLease } from "../providers/compute/provider-api-store.ts";

/** How a job was paid for. Stored as an integer; byok is reserved, nothing writes it yet. */
export const USAGE_TYPE = {
  /** A partner runner paid from the RelayRunner balance (Provider API). */
  credits: 1,
  /** A provider's runner on the workspace's own account, by label. */
  subscription: 2,
  /** GitHub's hosted runners. */
  github: 3,
  /** A connected machine, or a runner the workspace hosts itself. */
  machine: 4,
  /** A partner runner on the workspace's own provider key. Reserved. */
  byok: 5,
} as const;

/** How sure a job's cost is. Stored as an integer. */
export const COST_BASIS = {
  /** The runner's price times the job's time. */
  estimated: 1,
  /** Exact: the provider bills from the job's time, at a price RelayRunner knows. */
  calculated: 2,
  /** The provider's own usage report for the job. */
  reported: 3,
  /** The Credits receipt: what the balance was charged. */
  receipt: 4,
  /** Nothing to pay: a machine, or GitHub's standard runners in a public repo. */
  free: 5,
} as const;

/** Bases an estimate never overwrites. */
export const FINAL_BASES = [COST_BASIS.reported, COST_BASIS.receipt] as const;

export interface JobCost {
  usageType: number;
  provider: string;
  costMicros: number | null;
  costBasis: number;
}

/** A finished job as its cost reads it. */
export interface CostedJob {
  /** GitHub's job id. */
  id: number;
  labels: string[];
  runnerName: string | null;
  runnerGroupName: string | null;
  repositoryId: number;
  startedAt: Date | null;
  completedAt: Date;
}

const MICROS = 1_000_000;

/**
 * The estimate for a finished job, or null for one no runner ran (cancelled while queued) and for
 * the Router's pick jobs, which only route their run. Reads the repository's visibility for
 * GitHub's runners, and the lease's listed price for a Credits job.
 */
export async function estimateJobCost(
  db: Db,
  book: PriceBook,
  job: CostedJob,
): Promise<JobCost | null> {
  const { labels, runnerGroupName, startedAt, completedAt } = job;
  if (!startedAt || !job.runnerName || usesRelayRunner(labels)) return null;
  const runMs = Math.max(0, completedAt.getTime() - startedAt.getTime());
  const at = completedAt.getTime();

  const sandbox = sandboxOfLabels(labels);
  if (sandbox && isLeaseProvider(sandbox.provider)) {
    // A Credits job: what its receipt charged, when the receipt landed first (receiptJobCost
    // writes it onto the job otherwise). Until then, its lease's listed price, sold, for the
    // seconds it ran, billed as the provider bills them: at least the minimum, in whole increments.
    const charged = await receiptCharge(db, job.id);
    if (charged)
      return {
        usageType: USAGE_TYPE.credits,
        provider: charged.provider,
        costMicros: charged.amountMicros,
        costBasis: COST_BASIS.receipt,
      };
    // The pool's label names no provider: its lease does.
    const lease = await labelLease(db, sandbox.label);
    const price = lease?.price ?? null;
    const seconds = price ? billableSeconds(Math.ceil(runMs / 1000), price) : 0;
    return {
      usageType: USAGE_TYPE.credits,
      provider: lease?.provider ?? sandbox.provider,
      costMicros: price ? sellMicros(leaseCostMicros(String(seconds), price)) : null,
      costBasis: COST_BASIS.estimated,
    };
  }

  const env = environmentFor(labels, runnerGroupName, null);
  const provider = providerOfEnvironment(env.key, isCatalogProvider);
  // A connected machine or a runner the workspace hosts: `self-hosted` labels, or a runner group
  // of its own (a machine route's `rr-` label names no provider).
  const cls = runnerClass(labels, runnerGroupName);
  const selfHosted = provider === "machine" || (provider === "other" && cls === "self-hosted");
  if (selfHosted)
    return {
      usageType: USAGE_TYPE.machine,
      provider: "machine",
      costMicros: 0,
      costBasis: COST_BASIS.free,
    };

  // GitHub's standard runners are free in a public repo; a larger runner, a label nothing prices
  // and the services pay either way. Unknown visibility counts as private.
  const github = provider === "github" || provider === "other";
  if (
    provider === "github" &&
    freeInPublicRepos(labels, runnerGroupName) &&
    (await repositoryPrivate(db, job.repositoryId)) === false
  )
    return { usageType: USAGE_TYPE.github, provider, costMicros: 0, costBasis: COST_BASIS.free };
  const perMinute = minuteRate(book, labels, runnerGroupName, null, at);
  return {
    usageType: github ? USAGE_TYPE.github : USAGE_TYPE.subscription,
    provider,
    costMicros: Math.round(jobBilledMinutes(labels, runnerGroupName, runMs) * perMinute * MICROS),
    costBasis: COST_BASIS.estimated,
  };
}

// What the job's receipt charged and for which provider, or null when it has none yet.
async function receiptCharge(db: Db, jobId: number) {
  const [row] = await db
    .select({ provider: schema.receipt.provider, amountMicros: schema.receipt.amountMicros })
    .from(schema.receipt)
    .where(eq(schema.receipt.jobId, jobId))
    .limit(1);
  return row ?? null;
}

/**
 * Puts a receipt's charge on its job as the job's final cost, for the batch that writes the
 * receipt. Does nothing when the job has no row yet: estimateJobCost reads the receipt when its
 * `completed` arrives. Safe to repeat.
 */
export const receiptJobCost = (
  db: Db,
  receipt: { jobId: number; provider: string; amountMicros: number },
) =>
  db
    .update(schema.jobTiming)
    .set({
      usageType: USAGE_TYPE.credits,
      provider: receipt.provider,
      costMicros: receipt.amountMicros,
      costBasis: COST_BASIS.receipt,
    })
    .where(eq(schema.jobTiming.id, receipt.jobId));

// Whether the repository is private, or null when RelayRunner has no row for it.
async function repositoryPrivate(db: Db, repositoryId: number): Promise<boolean | null> {
  const repo = schema.githubRepository;
  const [row] = await db
    .select({ private: repo.private })
    .from(repo)
    .where(eq(repo.id, repositoryId))
    .limit(1);
  return row?.private ?? null;
}
