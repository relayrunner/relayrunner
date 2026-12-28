// What to say about a machine that keeps failing its jobs in setup, such as one whose disk keeps
// filling up. Free of the API client, so tests can load it.
import { sinceText } from "@relayrunner/email/since-text";
import type { Machine } from "./machines.ts";
import { formatTime } from "./time-zone.ts";

/**
 * "started failing 4 times in the last 2 days", for a machine whose jobs did so more than once
 * since it was last fine for a few days. Null for any other.
 */
export function startedFailing({ recentFailures }: Machine, now = Date.now()) {
  if (!recentFailures || recentFailures.times < 2) return null;
  const { times, since } = recentFailures;
  return `started failing ${times} times in the last ${sinceText(new Date(since), new Date(now))}`;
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
  const often = startedFailing(machine, now);
  const fix = full ? "Free up space on it" : "Check the runner on that machine";
  const recovered = recentFailures?.recoveredAt;
  const sentences = [
    !unhealthy && (full ? "Its disk was full." : "Its jobs were failing in setup."),
    !unhealthy &&
      recovered &&
      `A job got past setup on ${formatTime(recovered, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })}, so it takes jobs again.`,
    often && `Jobs here ${often}.`,
    unhealthy
      ? `${fix}${machine.canRevoke ? ", then try again" : ""}.`
      : `${fix} so it doesn't happen again.`,
  ];
  return sentences.filter(Boolean).join(" ");
}
