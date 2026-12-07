import { api } from "@/lib/api";
import { zoneOffset } from "@/lib/time-zone";
import type { RunnerJob, RunnerReport } from "@relayrunner/api-types";
export type { RunnerJob, RunnerReport };

/** The reader's minutes east of UTC, in their chosen zone, which bars are cut at. */
export const utcOffset = () => zoneOffset(Date.now());

export function getRunnerReport(key: string, { from, to }: { from: number; to: number }) {
  const query = new URLSearchParams({
    key,
    from: String(from),
    to: String(to),
    utcOffset: String(utcOffset()),
  });
  return api<RunnerReport>(`/job-times/runner?${query}`);
}
