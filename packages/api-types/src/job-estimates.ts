// GET /api/workspaces/:id/job-estimates (apps/api/src/reports/job-estimates.ts): what each routed job
// should take and cost on every step of a runner order. Times are ms, prices USD at list price.
import type { RunnerKey } from "@relayrunner/runner-order";

/**
 * What an estimate's time is based on:
 * - `runs`: the job's own runs on that runner.
 * - `speed`: its runs elsewhere, scaled by how the two runners compare on jobs both ran.
 * - `few`: its own runs there, too few to go by.
 * - `size`: its runs on another runner with as many vCPUs, taken as they are. A guess.
 * - `none`: nothing to go on, so there's no time.
 */
export type EstimateBasis = "runs" | "speed" | "few" | "size" | "none";

export interface StepEstimate {
  /** The runner the job would get there, such as `ubuntu-24.04`. */
  runner: string;
  /** The usual run time, or null with nothing to base it on. */
  ms: number | null;
  /** What a run that long costs, or null without a time or a known price. */
  usd: number | null;
  basis: EstimateBasis;
  /** Successful runs behind the time: on this runner, or on `from`. */
  runs: number;
  /** `speed` and `size`: the runner the time was worked out from. */
  from?: string;
  /** `speed`: how many jobs ran on both runners often enough to compare them. */
  sharedJobs?: number;
  /** The job's times are too uneven to estimate from. */
  varies?: true;
}

export interface JobEstimate {
  repositoryId: number;
  repository: string;
  workflow: string | null;
  /** The job's name, such as `test (node 24)` for one leg of a matrix. */
  name: string;
  /** Its runs the Router placed in the window. */
  runs: number;
  /** By provider. One the job can't run on is left out. */
  steps: Partial<Record<RunnerKey, StepEstimate>>;
}

/** The same order with one provider moved to the top, over the window's runs. */
export interface OrderAlternative {
  first: RunnerKey;
  /** Runs that would have gone there instead. */
  runs: number;
  /** What it would have saved. Negative when it costs more or takes longer. */
  usdSaved: number;
  msSaved: number;
}

export interface JobEstimates {
  days: number;
  /** The order's providers, first to last, each once. Steps turned off are left out. */
  order: RunnerKey[];
  /** Most runs first, the busiest 100. */
  jobs: JobEstimate[];
  /** Orders that would have saved money or time, the most money first. */
  alternatives: OrderAlternative[];
}

/** Whether an estimate is sound enough to add up: not a guess, and with a time and a price. */
const isSolid = (
  step: StepEstimate | undefined,
): step is StepEstimate & { ms: number; usd: number } =>
  !!step &&
  step.ms !== null &&
  step.usd !== null &&
  !step.varies &&
  (step.basis === "runs" || step.basis === "speed");

/** Runs the Router sent to one step, and the providers it had passed over by then. */
export interface PlacedRuns {
  step: string;
  passed: string[];
  runs: number;
}

/**
 * What `placed` would have saved with each later provider of `order` at its top. It compares
 * estimates with estimates, never with what a run really took, so one slow run isn't put down to its
 * runner. A run that provider had already passed on stays where it went: the step was full, over
 * its cap or not set up for the job.
 */
export function orderAlternatives(
  order: RunnerKey[],
  jobs: { steps: JobEstimate["steps"]; placed: PlacedRuns[] }[],
): OrderAlternative[] {
  return (
    order
      .slice(1)
      .map((first) => {
        const total: OrderAlternative = { first, runs: 0, usdSaved: 0, msSaved: 0 };
        for (const { steps, placed } of jobs) {
          const there = steps[first];
          if (!isSolid(there)) continue;
          for (const { step, passed, runs } of placed) {
            const here = steps[step as RunnerKey];
            if (step === first || passed.includes(first) || !isSolid(here)) continue;
            total.runs += runs;
            total.usdSaved += runs * (here.usd - there.usd);
            total.msSaved += runs * (here.ms - there.ms);
          }
        }
        return total;
      })
      // Less than a cent and a minute is nothing to act on.
      .filter(({ usdSaved, msSaved }) => usdSaved >= 0.01 || msSaved >= 60_000)
      .sort((a, b) => b.usdSaved - a.usdSaved || b.msSaved - a.msSaved)
  );
}
