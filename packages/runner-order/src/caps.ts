// What a step's cap works out to, for the Router and the dashboard's preview of it. Apart from
// core.ts, which the dashboard's first load includes.
import { FREE_MINUTES, type FreeMinutesProvider } from "./core.ts";
import type { MinutesLimit } from "./schema.ts";

/**
 * The minutes a limit stops at: its share of the quota or its own number, whichever comes first. A
 * number past the quota stops at the quota, since minutes past it are what a spend limit caps.
 */
export const limitMinutes = (
  { percent, minutes }: Pick<MinutesLimit, "percent" | "minutes">,
  quotaMinutes: number,
) => Math.min((quotaMinutes * percent) / 100, minutes ?? Infinity);

/**
 * The free minutes an account has when no connection says: the provider's usual number, or 0 for
 * Groundbox and Avrea, where not every plan has them.
 */
export const usualFreeMinutes = (key: FreeMinutesProvider) =>
  key === "groundbox" || key === "avrea" ? 0 : FREE_MINUTES[key];

/**
 * What an account pays a provider with free minutes, which a monthly spend limit counts: its jobs at
 * list price (`spentUsd`) less what the free minutes are worth, or what the provider says it billed
 * past them when that's more.
 */
export const paidUsd = (
  spentUsd: number,
  freeMinutes: number,
  freeMinuteUsd: number,
  billedUsd = 0,
) => Math.max(0, billedUsd, spentUsd - freeMinutes * freeMinuteUsd);
