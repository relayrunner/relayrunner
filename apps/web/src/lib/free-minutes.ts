import { queryOptions } from "@tanstack/react-query";
import type { HeldReason } from "@relayrunner/activity";
import {
  BOAT_INCLUDED_MINUTE_USD,
  FREE_MINUTES,
  FREE_MINUTES_PROVIDERS,
  type FreeMinutesProvider,
  RUNNER_LABELS,
} from "@relayrunner/runner-order";
import { api } from "./api";
import { monthReset, utcShortDate } from "./time-zone";

// A hosted provider's free minutes this month (GET /api/providers/<provider>/minutes), counted
// from the workspace's connection in Settings › Providers: Blacksmith's from its hourly usage
// sync, Groundbox's read live from its account, and Checklane's counted from the jobs RelayRunner
// saw finish there, with nothing to connect. Boat's are the VM time its plan includes, read live
// from its /limits and shown in dollars. The Router's step for that provider can stop at a share
// of them. The shape mirrors BlacksmithMinutes
// (apps/api/src/providers/minutes/blacksmith-minutes.ts), GroundboxMinutesView
// (apps/api/src/providers/connections/groundbox-account.ts) and BoatMinutesView
// (apps/api/src/providers/connections/boat-limits.ts).
export type FreeMinutesReason =
  | "not_connected"
  | "not_synced"
  | "token_rejected"
  | "sync_failed"
  // Groundbox only: its account couldn't be read just now, or its plan has no free minutes.
  | "read_failed"
  | "no_free_minutes";

export interface FreeMinutes {
  status: "ok" | "not_available";
  reason: FreeMinutesReason | null;
  // The provider's organization or team.
  accountLogin: string;
  quotaMinutes: number;
  // Blacksmith's are 2-vCPU minutes, the way it counts its free minutes.
  usedMinutes: number;
  burnRatePerHour: number | null;
  cycleStart: string;
  // When the count was synced, or for Groundbox read.
  syncedAt: string | null;
  // Blacksmith only: the minutes from jobs that asked for it by name instead of going through a
  // relay, which a step's limit can't hold back, and the busiest of those jobs.
  direct?: DirectMinutes;
  // Groundbox only: why it would hold jobs now, and its CI spend this month in dollars.
  held?: HeldReason | null;
  ciSpentUsd?: number | null;
  // Groundbox only: the team's plan (free, monthly, annual, sponsored) and its credit left in
  // dollars. A plan without free minutes (reason no_free_minutes) is named in the Router.
  plan?: string | null;
  balanceUsd?: number | null;
  // Boat only: when the included time resets (its billing period, not the calendar month), the
  // plan's monthly fee, and what a minute of included time is worth.
  resetsAt?: string | null;
  planUsd?: number | null;
  usdPerMinute?: number;
}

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

/**
 * An amount of a provider's allowance: "2,400" (followed by `unit`), or for Boat, whose included
 * time reads in dollars, "$18.40".
 */
export function allowanceAmount(
  provider: FreeMinutesProvider,
  minutes: number,
  free?: FreeMinutes | null,
) {
  return provider === "boat"
    ? includedUsd(minutes, free)
    : Math.round(minutes).toLocaleString("en-US");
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

/** Free minutes from jobs that skipped the router. Mirrors the API's DirectMinutes. */
export interface DirectMinutes {
  minutes: number;
  jobs: {
    repository: string | null;
    workflow: string | null;
    job: string | null;
    minutes: number;
  }[];
}

/** Whether the provider says its plan has no free minutes, so a minutes limit has nothing to count. */
export const noFreeMinutes = (minutes: FreeMinutes | null | undefined) =>
  minutes?.reason === "no_free_minutes";

/** Each free-minutes provider's count, null where it couldn't be read. */
export type FreeMinutesByProvider = Partial<Record<FreeMinutesProvider, FreeMinutes | null>>;

export function getFreeMinutes(provider: FreeMinutesProvider) {
  return api<FreeMinutes>(`/providers/${provider}/minutes`);
}

/** Every provider's count, each null when its read fails, so a page loads without them. */
export async function getAllFreeMinutes(): Promise<FreeMinutesByProvider> {
  const counts = await Promise.all(
    FREE_MINUTES_PROVIDERS.map((provider) => getFreeMinutes(provider).catch(() => null)),
  );
  return Object.fromEntries(FREE_MINUTES_PROVIDERS.map((p, i) => [p, counts[i]]));
}

/** Whether the count is there to stop at: connected, and synced or read. */
export const counted = (minutes: FreeMinutes | null | undefined): minutes is FreeMinutes =>
  minutes?.status === "ok";

/**
 * Every provider's free minutes, as a query: a step's limit shows once they're back, so a page
 * doesn't wait on a provider's API for them. None when they can't be read.
 */
export const allFreeMinutesQuery = queryOptions({
  queryKey: ["free-minutes"],
  queryFn: () => getAllFreeMinutes().catch((): FreeMinutesByProvider => ({})),
  staleTime: 30_000,
});
