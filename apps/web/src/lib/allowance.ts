import {
  BOAT_INCLUDED_MINUTE_USD,
  FREE_MINUTES,
  type FreeMinutesProvider,
  RUNNER_LABELS,
} from "@relayrunner/runner-order";
import type { FreeMinutes } from "./free-minutes";
import { monthReset, utcShortDate } from "./time-zone";

// How a provider's free minutes, or Boat's included VM time, read in words. Apart from
// free-minutes.ts so the Router's and provider pages' wording stays out of the first load.

/** What a provider's allowance is called: "free minutes", or Boat's "included VM time". */
export const allowanceName = (provider: FreeMinutesProvider) =>
  provider === "boat" ? "included VM time" : "free minutes";

/** The same, as a heading. */
export const allowanceTitle = (provider: FreeMinutesProvider) =>
  provider === "boat" ? "Included VM time" : "Free minutes";

/** "$20", or "$10.92" when there are cents. */
const dollars = (n: number) =>
  n.toLocaleString("en-US", {
    style: "currency",
    currency: "USD",
    minimumFractionDigits: Math.abs(n - Math.round(n)) < 0.005 ? 0 : 2,
    maximumFractionDigits: 2,
  });

/** A dollar amount of Boat's included time, from its minutes: "$18.40". */
export function includedUsd(minutes: number, free?: FreeMinutes | null) {
  return dollars(minutes * (free?.usdPerMinute ?? BOAT_INCLUDED_MINUTE_USD));
}

/** The whole allowance in words: "3,000 free minutes", or "$20 of included VM time". */
export function allowanceTotal(provider: FreeMinutesProvider, free?: FreeMinutes | null) {
  const quota = free?.quotaMinutes ?? FREE_MINUTES[provider];
  return provider === "boat"
    ? `${includedUsd(quota, free)} of included VM time`
    : `${Math.round(quota).toLocaleString("en-US")} free minutes`;
}

/** The day the allowance next resets: Boat's period end, else the next UTC month: "Dec 1". */
export function allowanceResets(free: Pick<FreeMinutes, "cycleStart" | "resetsAt">) {
  if (free.resetsAt) return utcShortDate(free.resetsAt);
  return monthReset(free.cycleStart);
}

/** "Groundbox's sponsored plan", "Boat's $20 plan", or "Boat's plan" when the plan wasn't given. */
export function planName(provider: FreeMinutesProvider, free: FreeMinutes | null) {
  const plan = provider === "boat" && free?.planUsd ? dollars(free.planUsd) : free?.plan?.trim();
  return `${RUNNER_LABELS[provider]}'s ${plan ? `${plan} ` : ""}plan`;
}
