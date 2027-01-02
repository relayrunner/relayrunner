import { queryOptions, useQueries } from "@tanstack/react-query";
import type { HeldReason } from "@relayrunner/activity";
import {
  FREE_MINUTES_PROVIDERS,
  type FreeMinutesProvider,
  type RunnerStep,
} from "@relayrunner/runner-order";
import { api } from "./api";
import type { DirectMinutes } from "@relayrunner/api-types";
export type { DirectMinutes };

// A hosted provider's free minutes this month (GET /api/providers/<provider>/minutes), counted
// from the workspace's connection on the provider's Connection panel: Blacksmith's from its hourly usage
// sync, Groundbox's read live from its account, and Checklane's and Jog's counted from the jobs RelayRunner
// saw finish there, with nothing to connect. The Router's step for that provider can stop at a
// share of them. The shape mirrors BlacksmithMinutes (apps/api/src/providers/minutes/blacksmith-minutes.ts) and
// GroundboxMinutesView (apps/api/src/providers/connections/groundbox-account.ts).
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
  // When they start over: on the provider's reset day, or with `resetReported` the date the
  // provider's own account says, whatever day is set here.
  resetsAt: string;
  resetReported?: true;
  // When the count was synced, or for Groundbox read.
  syncedAt: string | null;
  // The same, only for a count that can fall behind (Blacksmith's hourly sync): a strict limit stops
  // trusting it once it's old.
  readAt?: string | null;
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
}

/** What a provider counts its free minutes in: all but Groundbox count 2-vCPU minutes. */
export const freeMinutesUnit = (provider: FreeMinutesProvider) =>
  provider === "groundbox" ? "min" : "2-vCPU min";

/** Whether the provider says its plan has no free minutes, so a minutes limit has nothing to count. */
export const noFreeMinutes = (minutes: FreeMinutes | null | undefined) =>
  minutes?.reason === "no_free_minutes";

/** Each free-minutes provider's count, null where it couldn't be read. */
export type FreeMinutesByProvider = Partial<Record<FreeMinutesProvider, FreeMinutes | null>>;

export function getFreeMinutes(provider: FreeMinutesProvider) {
  return api<FreeMinutes>(`/providers/${provider}/minutes`);
}

/** One provider's count, as a query. Null when it can't be read. */
export const freeMinutesQuery = (provider: FreeMinutesProvider) =>
  queryOptions({
    queryKey: ["free-minutes", provider],
    queryFn: () => getFreeMinutes(provider).catch(() => null),
    staleTime: 30_000,
  });

// Only providers in the order need a count. Even an absent step used to trigger a
// live account read from Groundbox, holding every other step up until it replied.
export function minutesProviders(steps: RunnerStep[]) {
  return FREE_MINUTES_PROVIDERS.filter((provider) => steps.some(({ key }) => key === provider));
}

/** One request per distinct provider, including any steps just added in the editor. */
export function useOrderMinutes(steps: RunnerStep[]): FreeMinutesByProvider {
  const providers = minutesProviders(steps);
  const answers = useQueries({ queries: providers.map(freeMinutesQuery) });
  const minutes: FreeMinutesByProvider = {};
  providers.forEach((provider, i) => {
    const value = answers[i]!.data;
    if (value !== undefined) minutes[provider] = value;
  });
  return minutes;
}

/** Whether the count is there to stop at: connected, and synced or read. */
export const counted = (minutes: FreeMinutes | null | undefined): minutes is FreeMinutes =>
  minutes?.status === "ok";
