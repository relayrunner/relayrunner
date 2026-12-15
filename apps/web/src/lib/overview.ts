// The Overview page's report (GET /api/overview): a range of the workspace's CI at a glance.
import type { OverviewReport, OverviewTotals } from "@relayrunner/api-types";
import { api } from "./api";
import { getSignals } from "./signals";
import { reportQuery, type TimeRange } from "./time-range";

/** The page's own report, with the signals beside it. The page works without the signals. */
export async function getOverview(range: TimeRange) {
  const [report, signals] = await Promise.all([
    api<OverviewReport>(`/overview?${reportQuery(range)}`),
    getSignals(range).catch(() => null),
  ]);
  return { report, signals };
}

export type Overview = Awaited<ReturnType<typeof getOverview>>;

/** The change from `before` to `now` in whole percent, or null with nothing to compare. */
export function changeOf(now: number | null, before: number | null | undefined) {
  if (now === null || !before) return null;
  return Math.round(((now - before) / before) * 100);
}

/** What the compared jobs saved against GitHub-hosted runners, or null with none to compare. */
export const savedOf = ({ githubCost, comparedCost }: OverviewTotals) =>
  githubCost === null || comparedCost === null ? null : Math.max(0, githubCost - comparedCost);
