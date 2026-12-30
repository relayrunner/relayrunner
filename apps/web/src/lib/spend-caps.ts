import { BALANCE_KEY, type HostedProviderId } from "@relayrunner/providers";
import {
  isOneTimeLimit,
  isPastFreeLimit,
  isFreeMinutesProvider,
  isStrictLimit,
  isUsableCount,
  limitMinutes,
  maxRunningOf,
  maxWaitOf,
  nextReset,
  paidUsd,
  RUNNER_LABELS,
  type RunnerKey,
  type RunnerStep,
  type RunningMax,
  runningText,
  usualFreeMinutes,
} from "@relayrunner/runner-order";
import { type AccountUsage, hasQuota } from "./actions-usage";
import {
  counted,
  type FreeMinutes,
  type FreeMinutesByProvider,
  noFreeMinutes,
} from "./free-minutes";
import type { ProviderSpend } from "./provider-spend";

// What the Router's steps say about their spend caps: what hands a job on to the next step,
// whether a step can be reached, and whether its cap is used up this month.

/**
 * The free minutes a provider's monthly spend cap leaves out, like the Router: the provider's own
 * number, else its usual one. Groundbox and Avrea only count once their connection says, since not
 * every plan has them.
 */
export function minutesLeftOut(key: RunnerKey, free: FreeMinutes | null | undefined) {
  if (!isFreeMinutesProvider(key) || noFreeMinutes(free)) return 0;
  return counted(free) ? free.quotaMinutes : usualFreeMinutes(key);
}

/**
 * What a step's spend cap counts: everything since the last reset for a one-time limit, else the
 * month's spend, past `freeMinutes` unless the cap was saved to count them.
 */
export function stepSpend(spend: ProviderSpend, step: RunnerStep, freeMinutes: number) {
  const key = step.key as HostedProviderId;
  if (isOneTimeLimit(step)) return spend.totals[key];
  const spent = spend.month[key];
  const countsFree = "spendLimit" in step && step.spendLimit && !isPastFreeLimit(step);
  if (spent === undefined || !freeMinutes || countsFree) return spent;
  return paidUsd(spent, freeMinutes, spend.freeMinuteUsd?.[key] ?? 0, spend.billed?.[key]);
}

/**
 * What sends a job on from `prev` to the next step, said from how `prev` is set up: "Once $50 is
 * spent on Boat", "When every runner is busy or offline", "When jobs wait over 10 min on Depot",
 * "When 32 vCPU are in use on Depot".
 */
export function handoffText(prev: RunnerStep): string {
  if (prev.skipped) return "It's turned off, so jobs go on";
  if (prev.key === "machine") return "When every runner is busy or offline";
  if (prev.key === BALANCE_KEY) return "When every provider is full, or the balance runs out";
  const label = RUNNER_LABELS[prev.key];
  const cap = capText(prev);
  const max = maxRunningOf(prev);
  const wait = maxWaitOf(prev);
  const busy = [
    ...(max ? [inUseText(max)] : []),
    ...(wait === undefined ? [] : [`jobs wait over ${wait} min`]),
  ];
  if (busy.length === 0) return cap ?? `When ${label} can't start the job`;
  if (!cap) return `When ${busy.join(" or ")} on ${label}`;
  return busy.length === 1
    ? `${cap}, or ${busy[0]}`
    : `${cap}, ${busy.slice(0, -1).join(", ")}, or ${busy.at(-1)}`;
}

// "32 vCPU are in use", "1 job is running".
const inUseText = ({ limit, unit }: RunningMax) =>
  unit === "vcpus"
    ? `${runningText(limit, unit)} are in use`
    : `${runningText(limit, unit)} ${limit === 1 ? "is" : "are"} running`;

/** The step with `minutes` as its `maxWait`, or with none. */
export function withMaxWait(step: RunnerStep, minutes: number | undefined): RunnerStep {
  const { maxWait: _, ...rest } = step as Extract<RunnerStep, { key: "github" }>;
  return (minutes === undefined ? rest : { ...rest, maxWait: { minutes } }) as RunnerStep;
}

/** The step with `max` as its `maxRunning`, or with none. */
export function withMaxRunning(step: RunnerStep, max: RunningMax | undefined): RunnerStep {
  const { maxRunning: _, ...rest } = step as Extract<RunnerStep, { key: "github" }>;
  return (max ? { ...rest, maxRunning: { [max.unit]: max.limit } } : rest) as RunnerStep;
}

// "Once $50 is spent on Boat", or null for a step without a cap.
function capText(prev: RunnerStep): string | null {
  const label = RUNNER_LABELS[prev.key];
  if ("limit" in prev && prev.limit) {
    const kind = isFreeMinutesProvider(prev.key) ? "free" : "included";
    if (prev.limit.minutes)
      return `Once ${prev.limit.minutes.toLocaleString("en-US")} of ${label}'s ${kind} minutes are used`;
    return prev.limit.percent >= 100
      ? `Once ${label}'s ${kind} minutes are used`
      : `Once ${prev.limit.percent}% of ${label}'s ${kind} minutes are used`;
  }
  if ("spendLimit" in prev && prev.spendLimit)
    return isOneTimeLimit(prev)
      ? `Once ${label} spend reaches $${prev.spendLimit.usd.toLocaleString("en-US")} total`
      : `Once $${prev.spendLimit.usd.toLocaleString("en-US")} is spent on ${label}${isPastFreeLimit(prev) ? " past its free minutes" : ""}`;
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
    // Jobs that find it busy still go to it, so only its cap turns them away.
    after: capText(cloud.at(-1)!)!,
    machine: on.some((step) => step.key === "machine"),
  };
}

/**
 * Why a step can never take a job, or null when it can: the same provider earlier in the order
 * with the same kind of cap set at least as high has already passed on every job this one would
 * see ("Blacksmith to 90%, then Blacksmith to 50%"). A step turned off above doesn't
 * count, nor does one that also passes jobs on while it's busy, unless this one does so as soon, or a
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
    if ((prevCap.minutes ?? Infinity) < (cap.minutes ?? Infinity)) return false;
    if (isStrictLimit(prev) && !isStrictLimit(step)) return false;
    const prevWait = maxWaitOf(prev);
    if (prevWait !== undefined && (maxWaitOf(step) ?? Infinity) > prevWait) return false;
    const prevMax = maxRunningOf(prev);
    const max = maxRunningOf(step);
    return !prevMax || (max?.unit === prevMax.unit && max.limit <= prevMax.limit);
  });
  return above
    ? `Never reached: the ${RUNNER_LABELS[step.key]} step above has the same or a higher cap.`
    : null;
}

function capOf(step: RunnerStep): { kind: string; value: number; minutes?: number } | null {
  if ("limit" in step && step.limit)
    return { kind: "minutes", value: step.limit.percent, minutes: step.limit.minutes };
  if ("spendLimit" in step && step.spendLimit)
    return { kind: isOneTimeLimit(step) ? "once" : "spend", value: step.spendLimit.usd };
  return null;
}

/**
 * What a GitHub-hosted step without a cap risks, or null when it has one: GitHub fails the jobs it
 * already has once it blocks the account's minutes, and only new ones go on. A GitHub step below a
 * capped one is there to take what the cap turns away, so it isn't warned about, nor is an account
 * whose minutes can't be read or whose budget lets jobs past it.
 */
export function uncappedGitHubText(
  steps: RunnerStep[],
  index: number,
  accounts: AccountUsage[],
): string | null {
  const blocks = ({ budget }: AccountUsage) => !budget || budget.preventFurtherUsage;
  if (!accounts.some((account) => hasQuota(account) && blocks(account))) return null;
  const step = steps[index]!;
  if (step.key !== "github" || step.skipped || capOf(step)) return null;
  const capped = (prev: RunnerStep) => prev.key === "github" && !prev.skipped && capOf(prev);
  if (steps.slice(0, index).some(capped)) return null;
  const risk =
    "No cap: if your included minutes run out and GitHub blocks more, jobs already sent here fail.";
  return steps.slice(index + 1).some((next) => !next.skipped)
    ? `${risk} Set a cap to send new jobs to the next step first.`
    : `${risk} Set a cap and add a runner below to send new jobs there first.`;
}

/**
 * A step's spend limit when this month's spend has reached it, with that spend: GitHub's bill past
 * included minutes across connected accounts, or a usage-billed provider's list-price spend
 * (stepSpend). Null under the limit, without one, or when the spend couldn't be read.
 */
export function spendCapReached(
  step: RunnerStep,
  accounts: AccountUsage[],
  spend: ProviderSpend | null,
  free: FreeMinutesByProvider,
) {
  if (!("spendLimit" in step) || !step.spendLimit) return null;
  const spentUsd =
    step.key !== "github"
      ? spend &&
        stepSpend(
          spend,
          step,
          minutesLeftOut(step.key, isFreeMinutesProvider(step.key) ? free[step.key] : null),
        )
      : accounts.length
        ? accounts.reduce((sum, account) => sum + account.netAmount, 0)
        : undefined;
  const { usd: limitUsd, once } = step.spendLimit;
  return spentUsd != null && spentUsd >= limitUsd ? { spentUsd, limitUsd, once } : null;
}

/**
 * When a step's monthly cap starts over: a minutes limit with its provider's free minutes, a
 * used-up spend limit on the provider's reset day, and GitHub's either way on the 1st.
 */
export function resetsAt(
  step: RunnerStep,
  accounts: AccountUsage[],
  free: FreeMinutesByProvider,
  spend: ProviderSpend | null,
  now = new Date(),
): Date {
  const count = "limit" in step && step.limit && isFreeMinutesProvider(step.key) && free[step.key];
  return count && !spendCapReached(step, accounts, spend, free)
    ? new Date(count.resetsAt)
    : nextReset(now.getTime(), spend?.resetDays?.[step.key as HostedProviderId]);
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
    const { limit } = step;
    const strict = isStrictLimit(step);
    const counts =
      step.key === "github" ? accounts : isFreeMinutesProvider(step.key) ? [free[step.key]] : [];
    const past = (count: AccountUsage | FreeMinutes | null | undefined) =>
      isUsableCount(count, strict, now.getTime()) &&
      count.usedMinutes >= limitMinutes(limit, count.quotaMinutes);
    if (counts.some(past)) return true;
  }
  return spendCapReached(step, accounts, spend, free) !== null;
}
