import {
  FREE_MINUTES,
  isFreeMinutesProvider,
  MACHINE_RUNNER_NOUNS,
  RUNNER_LABELS,
  type RunnerStep,
} from "@relayrunner/runner-order";
import { hasQuota, type AccountUsage } from "./actions-usage";
import { counted, type FreeMinutesByProvider, includedUsd, noFreeMinutes } from "./free-minutes";

// What the Router's steps say about their spend caps: each cap button, the connector text that
// says what hands a job on to the next step, and where a usage bar's cap tick sits.

/** The one GitHub account's included minutes, when exactly one connected account has a quota. */
export function githubQuota(accounts: AccountUsage[]) {
  const withQuota = accounts.filter(hasQuota);
  return withQuota.length === 1 ? withQuota[0]!.quotaMinutes! : null;
}

/**
 * Whether a step's minutes limit has nothing to count: its provider says the plan has no free
 * minutes (Groundbox's sponsored and paid plans), so the Router never stops at it.
 */
function limitHasNoMinutes(step: RunnerStep, free: FreeMinutesByProvider) {
  return isFreeMinutesProvider(step.key) && noFreeMinutes(free[step.key]);
}

/** A step's minutes quota: GitHub's included minutes, or a provider's free minutes. */
function quotaOf(step: RunnerStep, accounts: AccountUsage[], free: FreeMinutesByProvider) {
  if (step.key === "github") return githubQuota(accounts);
  if (!isFreeMinutesProvider(step.key)) return null;
  return free[step.key]?.quotaMinutes ?? FREE_MINUTES[step.key];
}

export const minutes = (n: number) => Math.round(n).toLocaleString("en-US");

/**
 * A minutes cap as an amount: "2,400 minutes", or "80% of minutes" with no quota to count. Each
 * GitHub account has its own quota, so with several the cap is a range: "1,600–2,400 minutes".
 */
function minutesCap(
  step: RunnerStep,
  percent: number,
  accounts: AccountUsage[],
  free: FreeMinutesByProvider,
) {
  // Boat's included VM time reads in dollars: "$16 of VM time".
  if (step.key === "boat") {
    const quota = quotaOf(step, accounts, free)!;
    return `${includedUsd((quota * percent) / 100, free.boat)} of VM time`;
  }
  const quotas =
    step.key === "github"
      ? accounts.filter(hasQuota).map((account) => account.quotaMinutes!)
      : [quotaOf(step, accounts, free)].filter((quota) => quota !== null);
  if (quotas.length === 0) return `${percent}% of minutes`;
  const low = minutes((Math.min(...quotas) * percent) / 100);
  const high = minutes((Math.max(...quotas) * percent) / 100);
  return `${low === high ? low : `${low}–${high}`} minutes`;
}

const spendCap = (usd: number) => `$${usd.toLocaleString("en-US")}/month`;

/** A step's spend cap as its button reads: "Up to 2,400 minutes", "Up to $100/month" or "No cap". */
export function capText(
  step: RunnerStep,
  accounts: AccountUsage[],
  free: FreeMinutesByProvider = {},
) {
  if (step.key === "machine") return "When available";
  if ("limit" in step && step.limit) {
    if (limitHasNoMinutes(step, free)) return "No minutes to track";
    return `Up to ${minutesCap(step, step.limit.percent, accounts, free)}`;
  }
  if ("spendLimit" in step && step.spendLimit) return `Up to ${spendCap(step.spendLimit.usd)}`;
  return "No cap";
}

/**
 * What sends a job on from `prev` to the next step, said in terms of how `prev` is set up. A
 * provider with no cap takes every job it can start, so the steps below it rarely run: `warn`.
 * Boat is the exception once it's connected (`boatConnected`), since the Router then passes jobs
 * on when Boat's plan runs out of job starts; until then, `connect` offers the connection. So is a
 * connected Groundbox, whose step passes on the jobs Groundbox would hold.
 */
export function handoffText(
  prev: RunnerStep,
  accounts: AccountUsage[],
  free: FreeMinutesByProvider,
  boatConnected = false,
): Handoff {
  if (prev.skipped) return { text: "While it's turned off, every job goes on", warn: false };
  if (prev.key === "machine") {
    const which = prev.runners ? MACHINE_RUNNER_NOUNS[prev.runners] : "machine";
    return { text: `When every ${which} is busy or offline`, warn: false };
  }
  const label = RUNNER_LABELS[prev.key];
  // A limit on free minutes the plan doesn't have never stops a job: the step reads as uncapped.
  if ("limit" in prev && prev.limit && !limitHasNoMinutes(prev, free))
    return {
      text: `Once ${minutesCap(prev, prev.limit.percent, accounts, free)} ${prev.key === "boat" ? "is" : "are"} used`,
      warn: false,
    };
  if ("spendLimit" in prev && prev.spendLimit)
    return { text: `Once ${spendCap(prev.spendLimit.usd)} is spent`, warn: false };
  if (prev.key === "boat") {
    if (boatConnected)
      return {
        text: "When Boat reaches its plan's limit on job starts, or can't start jobs",
        warn: false,
      };
    return {
      text: "Boat takes every job it can start, so the steps below rarely run",
      warn: true,
      connect: "Connect Boat",
    };
  }
  // Connected, Groundbox's step passes jobs on that Groundbox would hold (out of credit, at its
  // own spend cap, or the account held).
  if (prev.key === "groundbox" && free.groundbox && free.groundbox.reason !== "not_connected")
    return { text: "When Groundbox would hold the job", warn: false };
  return {
    text: `${label} takes every job it can start, so the steps below rarely run`,
    warn: true,
  };
}

/**
 * Why a step can never take a job, or null when it can: the same provider earlier in the order
 * with the same kind of cap set at least as high has already passed on every job this one would
 * see ("Blacksmith to 90%, then Blacksmith to 50%"). An uncapped step above is the connector's
 * warning instead. A step turned off above doesn't count.
 */
export function unreachableText(steps: RunnerStep[], index: number) {
  const step = steps[index]!;
  if (step.key === "machine" || step.skipped) return null;
  const cap = capOf(step);
  if (!cap) return null;
  const above = steps.slice(0, index).some((prev) => {
    const prevCap = prev.key === step.key && !prev.skipped ? capOf(prev) : null;
    return prevCap?.kind === cap.kind && prevCap.value >= cap.value;
  });
  return above
    ? `Never reached: the ${RUNNER_LABELS[step.key]} step above has the same or a higher cap.`
    : null;
}

function capOf(step: RunnerStep) {
  if ("limit" in step && step.limit) return { kind: "minutes", value: step.limit.percent };
  if ("spendLimit" in step && step.spendLimit) return { kind: "spend", value: step.spendLimit.usd };
  return null;
}

/** `connect`: a link to Settings › Providers, for a provider whose connection would stop the warning. */
export type Handoff = { text: string; warn: boolean; connect?: string };

/** How close a cap's tick may come to either end of its bar, in percent. */
const TICK_EDGE = 10;

/**
 * Where a bar's fill ends and its cap tick sits, in percent. The bar measures up to `full`
 * (a quota, or for a dollar cap a little past the cap), stretched or shrunk so the tick stays
 * TICK_EDGE from either end.
 */
export function barMarks(used: number, cap: number, full: number) {
  const scale = Math.min(Math.max(full, cap / ((100 - TICK_EDGE) / 100)), cap / (TICK_EDGE / 100));
  return { fill: Math.min((used / scale) * 100, 100), tick: (cap / scale) * 100 };
}

/**
 * A step's spend limit when this month's spend has reached it, with that spend: GitHub's bill past
 * included minutes across connected accounts, or a usage-billed provider's list-price spend. Null
 * under the limit, without one, or when the spend couldn't be read.
 */
export function spendCapReached(
  step: RunnerStep,
  accounts: AccountUsage[],
  spend: Partial<Record<string, number>> | null,
) {
  if (!("spendLimit" in step) || !step.spendLimit) return null;
  const spentUsd =
    step.key !== "github"
      ? spend?.[step.key]
      : accounts.length
        ? accounts.reduce((sum, account) => sum + account.netAmount, 0)
        : undefined;
  const limitUsd = step.spendLimit.usd;
  return spentUsd !== undefined && spentUsd >= limitUsd ? { spentUsd, limitUsd } : null;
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
  spend: Partial<Record<string, number>> | null,
) {
  if ("limit" in step && step.limit) {
    const percent = step.limit.percent / 100;
    if (step.key === "github") {
      const past = (account: AccountUsage) =>
        account.usedMinutes >= account.quotaMinutes! * percent;
      if (accounts.filter(hasQuota).some(past)) return true;
    } else {
      const count = isFreeMinutesProvider(step.key) ? free[step.key] : null;
      if (counted(count) && count.usedMinutes >= count.quotaMinutes * percent) return true;
    }
  }
  return spendCapReached(step, accounts, spend) !== null;
}
