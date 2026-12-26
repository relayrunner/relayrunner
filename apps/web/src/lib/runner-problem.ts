// What to say about a machine that keeps failing its jobs in setup, such as one whose disk keeps
// filling up. Imports only types and time-zone.ts, so tests can load it.
import type { Machine } from "./machines.ts";
import { formatTime } from "./time-zone.ts";

/** Whether its jobs started failing more than once since it was last fine for a few days. */
export const keepsFailing = (machine: Machine) => (machine.recentFailures?.times ?? 0) > 1;

/** "12 minutes", "3 hours", "2 days": how long ago `since` was, roughly. */
function lasted(since: number, now: number) {
  const minutes = Math.max(1, Math.round((now - since) / 60_000));
  const hours = Math.round(minutes / 60);
  const [count, unit] =
    minutes < 120
      ? [minutes, "minute"]
      : hours < 48
        ? [hours, "hour"]
        : [Math.round(hours / 24), "day"];
  return `${count} ${unit}${count === 1 ? "" : "s"}`;
}

/** "4 times in the last 2 days", for a machine that keeps failing. */
export function timesFailed({ recentFailures }: Machine, now = Date.now()) {
  if (!recentFailures) return "";
  return `${recentFailures.times} times in the last ${lasted(recentFailures.since, now)}`;
}

/**
 * The runner panel's sentences on a machine that's skipped, or was in the last few days, and how to
 * fix it. Null for one that's been fine.
 */
export function problemDetail(machine: Machine, now = Date.now()): string | null {
  const { unhealthy, recentFailures } = machine;
  const cause = unhealthy?.cause ?? recentFailures?.cause;
  if (!cause) return null;
  const full = cause === "disk_full";
  const again = keepsFailing(machine)
    ? `Jobs here started failing ${timesFailed(machine, now)}.`
    : "";
  const fix = full ? "Free up space on it" : "Check the runner on that machine";
  if (unhealthy)
    return [
      again,
      "Jobs go to the next runner in your order until one gets past setup here.",
      machine.canRevoke ? `${fix}, then try again.` : `${fix}.`,
    ]
      .filter(Boolean)
      .join(" ");
  const recovered = recentFailures?.recoveredAt;
  return [
    full ? "Its disk was full." : "Its jobs were failing in setup.",
    recovered
      ? `A job got past setup on ${formatTime(recovered, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })}, so it takes jobs again.`
      : "",
    again,
    `${fix} so it doesn't happen again.`,
  ]
    .filter(Boolean)
    .join(" ");
}
