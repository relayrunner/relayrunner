import type { RunnerStep } from "./schema.ts";

// A step's `maxRunning`. Kept out of core.ts, which every dashboard page loads: only the Router page
// and a run's details need this.

/** The highest `maxRunning` a step can set, in vCPUs or jobs. */
export const MAX_RUNNING = 10_000;

/** What a step's `maxRunning` counts. */
export type RunningUnit = "vcpus" | "jobs";

/** A step's `maxRunning`: the most its provider runs at once, in one unit. */
export interface RunningMax {
  limit: number;
  unit: RunningUnit;
}

/** A step's `maxRunning` with its unit, or undefined without one. */
export function maxRunningOf(step: RunnerStep): RunningMax | undefined {
  const max = "maxRunning" in step ? step.maxRunning : undefined;
  if (max?.vcpus !== undefined) return { limit: max.vcpus, unit: "vcpus" };
  if (max?.jobs !== undefined) return { limit: max.jobs, unit: "jobs" };
  return undefined;
}

/** "32 vCPU", "1 job" or "20 jobs": an amount of what a `maxRunning` counts. */
export const runningText = (amount: number, unit: RunningUnit) =>
  `${amount.toLocaleString("en-US")} ${unit === "vcpus" ? "vCPU" : amount === 1 ? "job" : "jobs"}`;
