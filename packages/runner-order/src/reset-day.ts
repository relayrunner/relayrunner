// The day of the month a provider's free minutes and monthly spend limit start over. Most count
// the calendar month, so it's the 1st unless someone sets another day for the provider. Days are
// UTC, and a day the month doesn't have is that month's last, so 31 is always the end of the month.

export const DEFAULT_RESET_DAY = 1;

export const isResetDay = (value: unknown): value is number =>
  Number.isInteger(value) && (value as number) >= 1 && (value as number) <= 31;

function resetIn(year: number, month: number, day: number) {
  const lastDay = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
  return new Date(Date.UTC(year, month, Math.min(day, lastDay)));
}

/** The UTC midnight starting the period `at` is in, for a provider that resets on `day`. */
export function periodStart(at: number, day = DEFAULT_RESET_DAY): Date {
  const date = new Date(at);
  const [year, month] = [date.getUTCFullYear(), date.getUTCMonth()];
  const reset = resetIn(year, month, day);
  return reset.getTime() <= at ? reset : resetIn(year, month - 1, day);
}

/** The next time a provider that resets on `day` starts over after `at`. */
export function nextReset(at: number, day = DEFAULT_RESET_DAY): Date {
  const start = periodStart(at, day);
  return resetIn(start.getUTCFullYear(), start.getUTCMonth() + 1, day);
}

/** A month after a period a provider says began at `start` (ISO). Null when it didn't say. */
export function monthAfter(start: string | null): string | null {
  const at = start ? new Date(start) : null;
  if (!at || Number.isNaN(at.getTime())) return null;
  return nextReset(at.getTime(), at.getUTCDate()).toISOString();
}
