import {
  isOneTimeLimit,
  isFreeMinutesProvider,
  isStrictLimit,
  isUsableCount,
  maxWaitOf,
  RUNNER_LABELS,
  type RunnerStep,
} from "@relayrunner/runner-order";
import type { AccountUsage } from "./actions-usage";
import type { FreeMinutes, FreeMinutesByProvider } from "./free-minutes";
import { type ProviderSpend, stepSpend } from "./provider-spend";

// What the Router's steps say about their spend caps: what hands a job on to the next step,
// whether a step can be reached, and whether its cap is used up this month.

/**
 * What sends a job on from `prev` to the next step, said from how `prev` is set up: "Once $50 is
 * spent on Boat", "When every runner is busy or offline", "When jobs wait over 10 min on Depot".
 */
export function handoffText(prev: RunnerStep): string {
  if (prev.skipped) return "It's turned off, so jobs go on";
  if (prev.key === "machine") return "When every runner is busy or offline";
  const label = RUNNER_LABELS[prev.key];
  const cap = capText(prev);
  const wait = maxWaitOf(prev);
  if (wait === undefined) return cap ?? `When ${label} can't start the job`;
  return cap
    ? `${cap}, or jobs wait over ${wait} min`
    : `When jobs wait over ${wait} min on ${label}`;
}

// "Once $50 is spent on Boat", or null for a step without a cap.
function capText(prev: RunnerStep): string | null {
  const label = RUNNER_LABELS[prev.key];
  if ("limit" in prev && prev.limit) {
    const kind = isFreeMinutesProvider(prev.key) ? "free" : "included";
    return prev.limit.percent >= 100
      ? `Once ${label}'s ${kind} minutes are used`
      : `Once ${prev.limit.percent}% of ${label}'s ${kind} minutes are used`;
  }
  if ("spendLimit" in prev && prev.spendLimit)
    return isOneTimeLimit(prev)
      ? `Once ${label} spend reaches $${prev.spendLimit.usd.toLocaleString("en-US")} total`
      : `Once $${prev.spendLimit.usd.toLocaleString("en-US")} is spent on ${label}`;
  return null;
}

/**
 * When every cloud step that's on has a cap, what sends jobs past the last of them ("Once $10 is
 * spent on Boat"), since nothing after it takes them: they fail with "no eligible runner". Null
 * when an uncapped step can take them. Self-hosted doesn't count as a way out, since machines go
 * offline; `machine` says whether one is in the order to take them while it's free.
 */
export function nowhereToSpill(steps: RunnerStep[]): { after: string; machine: boolean } | null {
  const on = steps.filter((step) => !step.skipped);
  const cloud = on.filter((step) => step.key !== "machine");
  const capped = (step: RunnerStep) =>
    ("limit" in step && !!step.limit) || ("spendLimit" in step && !!step.spendLimit);
  if (cloud.length === 0 || !cloud.every(capped)) return null;
  return {
    // Jobs that only wait too long there still go to it, so only its cap turns them away.
    after: capText(cloud.at(-1)!)!,
    machine: on.some((step) => step.key === "machine"),
  };
}

/**
 * Why a step can never take a job, or null when it can: the same provider earlier in the order
 * with the same kind of cap set at least as high has already passed on every job this one would
 * see ("Blacksmith to 90%, then Blacksmith to 50%"). A step turned off above doesn't
 * count, nor does one that also passes jobs on for their wait, unless this one does so as soon, or a
 * strict limit above a plain one, which takes the jobs passed on while usage is unknown.
 */
export function unreachableText(steps: RunnerStep[], index: number) {
  const step = steps[index]!;
  if (step.key === "machine" || step.skipped) return null;
  const cap = capOf(step);
  if (!cap) return null;
  const above = steps.slice(0, index).some((prev) => {
    const prevCap = prev.key === step.key && !prev.skipped ? capOf(prev) : null;
    if (prevCap?.kind !== cap.kind || prevCap.value < cap.value) return false;
    if (isStrictLimit(prev) && !isStrictLimit(step)) return false;
    const prevWait = maxWaitOf(prev);
    return prevWait === undefined || (maxWaitOf(step) ?? Infinity) <= prevWait;
  });
  return above
    ? `Never reached: the ${RUNNER_LABELS[step.key]} step above has the same or a higher cap.`
    : null;
}

function capOf(step: RunnerStep) {
  if ("limit" in step && step.limit) return { kind: "minutes", value: step.limit.percent };
  if ("spendLimit" in step && step.spendLimit)
    return { kind: isOneTimeLimit(step) ? "once" : "spend", value: step.spendLimit.usd };
  return null;
}

/**
 * A step's spend limit when this month's spend has reached it, with that spend: GitHub's bill past
 * included minutes across connected accounts, or a usage-billed provider's list-price spend. Null
 * under the limit, without one, or when the spend couldn't be read.
 */
export function spendCapReached(
  step: RunnerStep,
  accounts: AccountUsage[],
  spend: ProviderSpend | null,
) {
  if (!("spendLimit" in step) || !step.spendLimit) return null;
  const spentUsd =
    step.key !== "github"
      ? spend && stepSpend(spend, step)
      : accounts.length
        ? accounts.reduce((sum, account) => sum + account.netAmount, 0)
        : undefined;
  const { usd: limitUsd, once } = step.spendLimit;
  return spentUsd != null && spentUsd >= limitUsd ? { spentUsd, limitUsd, once } : null;
}

/**
 * Whether a step's own cap is used up this month, so the Router passes every job on until the
 * month resets, whatever the steps above it do. GitHub's minutes limit counts the account furthest
 * along, like the Router. A step with both a minutes limit and a spend limit closes at either.
 */
export function capReached(
  step: RunnerStep,
  accounts: AccountUsage[],
  free: FreeMinutesByProvider,
  spend: ProviderSpend | null,
  now = new Date(),
) {
  if ("limit" in step && step.limit) {
    const percent = step.limit.percent / 100;
    const strict = isStrictLimit(step);
    const counts =
      step.key === "github" ? accounts : isFreeMinutesProvider(step.key) ? [free[step.key]] : [];
    const past = (count: AccountUsage | FreeMinutes | null | undefined) =>
      isUsableCount(count, strict, now.getTime()) &&
      count.usedMinutes >= count.quotaMinutes * percent;
    if (counts.some(past)) return true;
  }
  return spendCapReached(step, accounts, spend) !== null;
}
