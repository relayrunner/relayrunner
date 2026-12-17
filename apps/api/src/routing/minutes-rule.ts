// The GitHub step's minutes limit (#117): while a step has `limit`, it takes a job only while the
// job's own GitHub account (its installation) has room left in its included Actions quota. Usage
// comes from the billing poll (#116, src/providers/minutes/actions-billing.ts) and is judged per account, never
// pooled across the workspace.
//
// Billing lags GitHub by up to ~90 minutes and the poll adds up to 15 more, so the step also stops
// once fewer minutes are left than the account burns in RUNWAY_HOURS: jobs started during the lag
// still fit under the quota.
//
// The Blacksmith step's limit works the same way on Blacksmith's free minutes
// (src/providers/minutes/blacksmith-minutes.ts).
//
// A usage that can't be read (no quota, not read yet, a read error) never blocks a step, unless its
// limit is strict: then the step passes the job on until a fresh count says there's room.
import { type MinutesLimit, STALE_MINUTES_HOURS } from "@relayrunner/runner-order";

/** What a minutes limit reads: a GitHub account's usage (AccountUsage), or Blacksmith's. */
export interface MinutesUsage {
  status: "ok" | "not_available";
  // The GitHub account, or the Blacksmith organization, whose minutes these are.
  accountLogin: string;
  quotaMinutes: number | null;
  usedMinutes: number;
  burnRatePerHour: number | null;
  // When the count was read (ISO), or null before its first read. Left out for a count that's
  // always current, such as one read live at the pick or counted from RelayRunner's own jobs.
  readAt?: string | null;
}

export const RUNWAY_HOURS = 2;

/** Why a limited GitHub or Blacksmith step passed a job on, with the numbers the Activity page shows. */
export interface MinutesSkip {
  // minutes_limit: used is at or past `percent` of the quota.
  // minutes_runway: under the limit, but fewer quota minutes are left than RUNWAY_HOURS of
  // recent burn.
  reason: "minutes_limit" | "minutes_runway";
  account: string;
  usedMinutes: number;
  quotaMinutes: number;
  percent: number;
  burnRatePerHour: number | null;
}

/** Why a strict limit passed a job on: the usage it checks can't be read, or is too old to trust. */
export interface MinutesUnknown {
  reason: "minutes_unknown";
  account: string;
  // When the count was last read (ISO), or null when it never was.
  readAt: string | null;
}

const STALE_MS = STALE_MINUTES_HOURS * 60 * 60_000;

/**
 * Null when the step may take the job, or why it can't. An account whose usage isn't available
 * (no quota, not read yet, a read error) or is stale only blocks a strict limit: otherwise a
 * missing number shouldn't stall CI.
 */
export function minutesCheck(
  usage: MinutesUsage | null,
  limit: MinutesLimit,
  now = Date.now(),
): MinutesSkip | MinutesUnknown | null {
  const { percent, strict } = limit;
  const readAt = usage?.readAt;
  // A count that's old still counts for a plain limit: it only ever undercounts.
  const stale =
    strict &&
    (readAt === null || (readAt !== undefined && !(now - Date.parse(readAt) <= STALE_MS)));
  if (!usage || usage.status !== "ok" || !usage.quotaMinutes || stale)
    return strict
      ? { reason: "minutes_unknown", account: usage?.accountLogin ?? "", readAt: readAt ?? null }
      : null;
  const { usedMinutes, quotaMinutes, burnRatePerHour, accountLogin } = usage;
  const skip = { account: accountLogin, usedMinutes, quotaMinutes, percent, burnRatePerHour };
  if (usedMinutes >= (quotaMinutes * percent) / 100) return { reason: "minutes_limit", ...skip };
  if (burnRatePerHour && quotaMinutes - usedMinutes < burnRatePerHour * RUNWAY_HOURS)
    return { reason: "minutes_runway", ...skip };
  return null;
}
