import { isFreeMinutesProvider, RUNNER_LABELS, type RunnerKey } from "@relayrunner/runner-order";
import { type AccountUsage, hasQuota } from "./actions-usage";
import {
  counted,
  type FreeMinutesByProvider,
  type FreeMinutesReason,
  freeMinutesUnit,
} from "./free-minutes";
import { runsOutAt } from "./minutes-pace";
import { viaBalance } from "./usage-methods";

/** One provider's included or free minutes this month, or null `minutes` when they couldn't be read. */
export type MinutesLeft = {
  id: string;
  key: RunnerKey;
  label: string;
  /** Named when the provider doesn't count plain minutes. */
  unit: string | null;
  minutes: {
    used: number;
    quota: number;
    /** When they run out at this pace, from `runsOutAt`. */
    outAt: number | null;
    resetsAt: string | null;
  } | null;
};

// Not read because there's nothing there, rather than because a read failed.
const NOTHING_TO_COUNT: FreeMinutesReason[] = ["not_connected", "not_synced", "no_free_minutes"];

/**
 * The included and free minutes of the providers in a runner order, in its order. A provider paid
 * from the balance is left out, since its free minutes don't apply, and so is one with none to count.
 */
export function minutesLeft(
  keys: RunnerKey[],
  free: FreeMinutesByProvider,
  accounts: AccountUsage[],
  installedApps: readonly string[] | null,
  now: number,
): MinutesLeft[] {
  return [...new Set(keys)].flatMap((key): MinutesLeft[] => {
    const label = RUNNER_LABELS[key];
    if (key === "github")
      return accounts.map((account) => {
        const row = {
          id: `github-${account.accountLogin}`,
          key,
          label: accounts.length > 1 ? `${label} · ${account.accountLogin}` : label,
          unit: null,
        };
        if (!hasQuota(account)) return { ...row, minutes: null };
        const { usedMinutes: used, cycleStart, projection } = account;
        const quota = account.quotaMinutes!;
        const resetsAt = projection?.resetsAt ?? null;
        const outAt = runsOutAt(used, quota, cycleStart, resetsAt, now, projection?.runsOutAt);
        return { ...row, minutes: { used, quota, outAt, resetsAt } };
      });
    if (!isFreeMinutesProvider(key) || viaBalance(key, installedApps)) return [];
    const minutes = free[key];
    const unit = freeMinutesUnit(key);
    const row = { id: key, key, label, unit: unit === "min" ? null : unit };
    const reason = minutes?.reason;
    if (reason && NOTHING_TO_COUNT.includes(reason)) return [];
    if (counted(minutes)) {
      const { usedMinutes: used, quotaMinutes: quota, cycleStart, resetsAt } = minutes;
      const outAt = runsOutAt(used, quota, cycleStart, resetsAt, now);
      return [{ ...row, minutes: { used, quota, outAt, resetsAt } }];
    }
    return [{ ...row, minutes: null }];
  });
}

/** The provider whose minutes run out next at this pace, or null when none is on course to. */
export function nextToRunOut(rows: MinutesLeft[]) {
  let next: { label: string; at: number } | null = null;
  for (const { label, minutes } of rows)
    if (minutes?.outAt && (!next || minutes.outAt < next.at)) next = { label, at: minutes.outAt };
  return next;
}
