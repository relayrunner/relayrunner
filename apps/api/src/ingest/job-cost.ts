// A finished job's cost, as job_timing stores it (schema.jobTiming's cost columns). Every job a
// runner ran gets one when its `completed` webhook is recorded (recordJobTiming in
// ./job-timings.ts): an estimate from the runner's price and the job's time. Later steps make it
// final from a better source (a Credits receipt, a provider's usage report) and never let an
// estimate overwrite one. The cost is always what the job cost the workspace: on Credits the sale
// at sellPrice, never what RelayRunner paid its supplier.
import {
  dayOf,
  githubLargerRate,
  type PriceBook,
  providerOfEnvironment,
  sellPrice,
} from "@relayrunner/providers";
import { isApiProvider, sandboxOfLabels } from "@relayrunner/providers/sandbox";
import { desc, eq } from "drizzle-orm";
import { type Db, schema } from "../db/index.ts";
import { isCatalogProvider } from "../providers/catalog/provider-catalog.ts";
import { environmentFor } from "../reports/environments.ts";
import { minuteRate } from "../reports/provider-report.ts";
import { billedMinutes, classRate, runnerClass } from "../reports/runner-rates.ts";
import { usesRelayRunner } from "../routing/labels.ts";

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
 * GitHub's runners, and the lease's quoted rate for a Credits job.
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
  if (sandbox && isApiProvider(sandbox.provider)) {
    // A Credits job: its lease's rate, at the sell price, for the seconds it ran.
    const rate = await leaseRate(db, sandbox.label);
    const price = rate ? sellPrice(sandbox.provider, rate, dayOf(completedAt)) : null;
    return {
      usageType: USAGE_TYPE.credits,
      provider: sandbox.provider,
      costMicros: price ? Math.ceil(((runMs / 1000) * price.microsPerMinute) / 60) : null,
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

  if (provider !== "github" && provider !== "other")
    return {
      usageType: USAGE_TYPE.subscription,
      provider,
      costMicros: Math.round(
        billedMinutes(runMs) * minuteRate(book, labels, runnerGroupName, null, at) * MICROS,
      ),
      costBasis: COST_BASIS.estimated,
    };

  // GitHub's runners, and labels nothing else claims, which the usage report also prices as
  // GitHub's. Only the standard runners are free in a public repo
  // (https://docs.github.com/en/billing/concepts/product-billing/github-actions): a larger runner
  // pays its own rate anywhere, and a label nothing prices pays the ubuntu-latest floor.
  const larger = githubLarger(provider, labels);
  const standard = !larger && cls !== "other" && cls !== "self-hosted";
  if (standard && (await repositoryPrivate(db, job.repositoryId)) === false)
    return { usageType: USAGE_TYPE.github, provider, costMicros: 0, costBasis: COST_BASIS.free };
  const perMinute = (larger ? book.usd("github", larger, at) : null) ?? classRate(book, cls, at);
  return {
    usageType: USAGE_TYPE.github,
    provider,
    costMicros: Math.round(billedMinutes(runMs) * perMinute * MICROS),
    costBasis: COST_BASIS.estimated,
  };
}

// A larger GitHub runner's price label, or null for a standard runner (or another provider's).
const githubLarger = (provider: string, labels: string[]) =>
  provider === "github"
    ? (labels.map(githubLargerRate).find((rate) => rate !== null) ?? null)
    : null;

/**
 * Whether a GitHub job ran on one of GitHub's standard runners, the only ones a plan's included
 * minutes cover (and the only ones free in a public repo).
 */
export const githubStandardRunner = (labels: string[], runnerGroupName: string | null) => {
  const env = environmentFor(labels, runnerGroupName, null);
  const provider = providerOfEnvironment(env.key, isCatalogProvider);
  const cls = runnerClass(labels, runnerGroupName);
  return (
    provider === "github" &&
    !githubLarger(provider, labels) &&
    cls !== "other" &&
    cls !== "self-hosted"
  );
};

// The rate the provider quoted for the label's latest lease, or null without one.
async function leaseRate(db: Db, label: string): Promise<string | null> {
  const request = schema.runnerRequest;
  const [row] = await db
    .select({ rate: request.rate })
    .from(request)
    .where(eq(request.label, label))
    .orderBy(desc(request.requestedAt))
    .limit(1);
  return row?.rate ?? null;
}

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
