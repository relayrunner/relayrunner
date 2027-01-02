import { isSandboxProvider } from "@relayrunner/providers";
import {
  hasSpendLimit,
  isFreeMinutesProvider,
  limitMinutes,
  machineRunnersOf,
  type MachineRunners,
  type RunnerStep,
} from "@relayrunner/runner-order";
import { type AccountUsage, hasQuota } from "./actions-usage";
import { capacity } from "./capacity";
import { counted, type DirectMinutes, type FreeMinutes, freeMinutesUnit } from "./free-minutes";
import type { Machine } from "./machines";
import { runsOutAt } from "./minutes-pace";
import type { ProviderSpend } from "./provider-spend";
import { minutesLeftOut, stepSpend } from "./spend-caps";

/**
 * A step's spend cap in one shape. `zero` stops at the included or free minutes (a minutes limit
 * at 100%), `minutes` before them; `percent` is a saved minutes limit under 100%, which the CLI and
 * agents can still set. `usd` is what's spent past the included or free minutes.
 */
export type Cap =
  | { kind: "free" }
  // `strict`: the step also passes jobs on while its minutes can't be read.
  | { kind: "zero"; strict?: true }
  | { kind: "minutes"; minutes: number; strict?: true }
  | { kind: "percent"; percent: number; strict?: true }
  // Without `pastFree` a provider's free minutes count too, as in caps saved before it existed.
  | { kind: "usd"; usd: number; once?: true; pastFree?: true }
  | { kind: "none" };

export const isMinutesCap = (cap: Cap) =>
  cap.kind === "zero" || cap.kind === "minutes" || cap.kind === "percent";

export function capOf(step: RunnerStep): Cap {
  if (step.key === "machine") return { kind: "free" };
  if ("limit" in step && step.limit) {
    const { percent, minutes, strict } = step.limit;
    if (minutes) return { kind: "minutes", minutes, strict };
    return percent >= 100 ? { kind: "zero", strict } : { kind: "percent", percent, strict };
  }
  if ("spendLimit" in step && step.spendLimit) {
    return { kind: "usd", ...step.spendLimit };
  }
  return { kind: "none" };
}

export const whole = (x: number) => Math.round(x).toLocaleString("en-US");
export const usd = (x: number) =>
  x.toLocaleString("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 2 });

/** A cap as set: "$0", "$10", "1,500 min", "80% of min", or "No limit". */
export function capLabel(cap: Cap) {
  if (cap.kind === "zero") return "$0";
  if (cap.kind === "minutes") return `${whole(cap.minutes)} min`;
  if (cap.kind === "percent") return `${cap.percent}% of min`;
  if (cap.kind === "usd") return `$${cap.usd.toLocaleString("en-US")}${cap.once ? " total" : ""}`;
  return "No limit";
}

/** A cap as the Limit column says it, with its period: "$10/mo", "1,500 min/mo", "$10 total". */
function limitLabel(cap: Cap) {
  const monthly = cap.kind === "minutes" || (cap.kind === "usd" && !cap.once);
  return `${capLabel(cap)}${monthly ? "/mo" : ""}`;
}

/** The machines a Self-hosted step can send a job to now, with their job slots. */
export function readySlots(machines: Machine[], runners?: MachineRunners) {
  return machines
    .filter(
      (machine) =>
        !machine.revokedAt &&
        !machine.paused &&
        machine.status?.online &&
        (!runners || machineRunnersOf(machine) === runners),
    )
    .map((machine) => {
      const { slots, running } = capacity(machine.status);
      return { machine, slots, busy: Math.min(running, slots) };
    });
}

export type StepUsage = {
  /** What's used, such as "1,240", "$12.40" or "3". Null when it can't be read. */
  used: string | null;
  /** The bar, only where a limit bounds the step. */
  bar: { used: number; of: number; label: string } | null;
  /** What bounds the step, in the unit `used` counts. */
  limit: string;
  /** The provider counts minutes only once it's connected. */
  connect?: true;
  /** When the minutes run out at this pace, in epoch ms. */
  outAt?: number | null;
  /** What the minutes are counted in, when it isn't plain minutes. */
  unit?: string;
  /** Minutes from jobs that skipped the router. */
  direct?: DirectMinutes | null;
};

/**
 * What the order's Used and Limit columns say for a step this month: minutes or dollars, whichever
 * its limit counts, and busy job slots for Self-hosted. Without a limit there's no bar, since it
 * would have no end to fill toward.
 */
export function stepUsage(
  step: RunnerStep,
  {
    account,
    machines,
    free,
    spend,
    now = Date.now(),
  }: {
    account: AccountUsage | null;
    machines: Machine[] | null;
    free: FreeMinutes | null;
    spend: ProviderSpend | null;
    now?: number;
  },
): StepUsage {
  const cap = capOf(step);
  const limit = limitLabel(cap);
  const unread: StepUsage = { used: null, bar: null, limit };

  if (step.key === "machine") {
    if (!machines) return { ...unread, limit: "—" };
    const ready = readySlots(machines, step.runners);
    if (ready.length === 0) return { ...unread, limit: "None online" };
    const of = ready.reduce((sum, { slots }) => sum + slots, 0);
    const used = ready.reduce((sum, { busy }) => sum + busy, 0);
    const slots = `${whole(of)} ${of === 1 ? "slot" : "slots"}`;
    return {
      used: whole(used),
      bar: { used, of, label: `${whole(used)} of ${slots} in use` },
      limit: slots,
    };
  }

  const dollars = (spent: number | null): StepUsage => {
    if (spent === null) return unread;
    if (cap.kind !== "usd") return { ...unread, used: usd(spent) };
    const label = `${usd(spent)} of the ${usd(cap.usd)} limit spent`;
    return { used: usd(spent), bar: { used: spent, of: cap.usd, label }, limit };
  };
  // The minutes a limit stops at, or the whole quota without one.
  const minutes = (
    used: number,
    quota: number,
    forecast: (end: number) => number | null,
  ): StepUsage => {
    const end = "limit" in step && step.limit ? Math.floor(limitMinutes(step.limit, quota)) : quota;
    const outAt = forecast(end);
    if (!isMinutesCap(cap)) return { ...unread, used: `${whole(used)} min`, outAt };
    return {
      used: whole(used),
      bar: { used, of: end, label: `${whole(used)} of ${whole(end)} minutes used` },
      limit: `${whole(end)} min/mo`,
      outAt,
    };
  };

  if (step.key === "github") {
    if (!account) return unread;
    if (isMinutesCap(cap) && !hasQuota(account)) return unread;
    if (cap.kind !== "usd" && hasQuota(account) && (isMinutesCap(cap) || !account.overageAmount)) {
      const quota = account.quotaMinutes!;
      const { projection } = account;
      return minutes(account.usedMinutes, quota, (end) =>
        runsOutAt(
          account.usedMinutes,
          end,
          account.cycleStart,
          projection?.resetsAt ?? null,
          now,
          // GitHub's own forecast is for the included minutes, not for a smaller limit.
          projection && end === quota ? projection.runsOutAt : undefined,
        ),
      );
    }
    return dollars(account.netAmount);
  }

  const spent =
    spend && hasSpendLimit(step.key) && !isSandboxProvider(step.key)
      ? (stepSpend(spend, step, minutesLeftOut(step.key, free)) ?? 0)
      : null;
  if (!isFreeMinutesProvider(step.key) || cap.kind === "usd") return dollars(spent);
  if (counted(free) && (isMinutesCap(cap) || free.usedMinutes < free.quotaMinutes)) {
    const unit = freeMinutesUnit(step.key);
    return {
      ...minutes(free.usedMinutes, free.quotaMinutes, (end) =>
        runsOutAt(free.usedMinutes, end, free.cycleStart, free.resetsAt, now),
      ),
      ...(unit !== "min" && { unit }),
      direct: free.direct,
    };
  }
  if (free?.reason === "not_connected") return { ...unread, connect: true };
  return dollars(spent);
}
