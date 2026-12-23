import type { LongWait } from "@relayrunner/api-types";
import {
  maxRunningOf,
  maxWaitOf,
  type RunnerStep,
  type RunningMax,
} from "@relayrunner/runner-order";
import type { AccountUsage } from "./actions-usage";

// When the Router page suggests a running limit. It's off unless someone sets it: hosted providers
// don't say what a plan allows, and a number that's too low sends jobs on while there's still room.

// Fewer long waits than this in 7 days is a busy hour, not a provider that keeps filling up.
const KEEPS_WAITING_JOBS = 10;

// How many jobs an account runs at once on GitHub's standard runners, by plan (Dec 2026,
// https://docs.github.com/en/actions/reference/limits). GitHub can raise it for an account.
const GITHUB_JOBS_AT_ONCE: Record<string, number> = {
  free: 20,
  pro: 40,
  team: 60,
  enterprise: 500,
  business_plus: 500,
};

/** The limit the step's plan has, or null when it isn't known: only GitHub says which plan it is. */
export function planLimit(key: RunnerStep["key"], account: AccountUsage | null): RunningMax | null {
  if (key !== "github" || !account) return null;
  const jobs = GITHUB_JOBS_AT_ONCE[account.enterprise ? "enterprise" : (account.plan ?? "")];
  return jobs ? { limit: jobs, unit: "jobs" } : null;
}

/**
 * How many jobs waited long on the step's provider lately, when a running limit would send new ones
 * on, or null. A step that already passes jobs on while it's busy isn't suggested one, and of a
 * provider's steps only the first that's on is. `next`: whether a later step can take the jobs,
 * which `usable` says of its provider.
 */
export function limitSuggestion(
  steps: RunnerStep[],
  index: number,
  waits: LongWait[],
  usable: (key: RunnerStep["key"]) => boolean = () => true,
): { jobs: number; next: boolean } | null {
  const step = steps[index]!;
  const same = (other: RunnerStep) => other.key === step.key && !other.skipped;
  if (step.skipped || steps.findIndex(same) !== index) return null;
  if (steps.some((s) => same(s) && (maxRunningOf(s) || maxWaitOf(s) !== undefined))) return null;
  const jobs = waits.find((wait) => wait.key === step.key)?.jobs ?? 0;
  if (jobs < KEEPS_WAITING_JOBS) return null;
  return {
    jobs,
    next: steps
      .slice(index + 1)
      .some((other) => !other.skipped && other.key !== step.key && usable(other.key)),
  };
}
