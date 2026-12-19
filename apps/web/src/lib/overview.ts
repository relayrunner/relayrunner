// The Overview page's report (GET /api/overview): a range of the workspace's CI at a glance.
import type { OverviewReport, OverviewTotals } from "@relayrunner/api-types";
import { api } from "./api";
import { getSignals } from "./signals";
import { reportQuery, resolveRange, type TimeRange } from "./time-range";
import { startOfDay } from "./time-zone";

/**
 * The page's own report, a bar a day from the reader's midnight (a week past a month), with the
 * signals beside it. The page works without the signals. `workspaceId` is another workspace an
 * operator picked (GET /api/admin/workspaces/:id/overview); without it, the signed-in workspace's.
 */
export async function getOverview(range: TimeRange, workspaceId?: string) {
  const origin = String(startOfDay(resolveRange(range).from));
  const base = workspaceId ? `/admin/workspaces/${encodeURIComponent(workspaceId)}` : "";
  const [report, signals] = await Promise.all([
    api<OverviewReport>(`${base}/overview?${reportQuery(range, { origin })}`),
    getSignals(range, {}, base).catch(() => null),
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
