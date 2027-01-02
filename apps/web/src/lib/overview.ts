// The Overview page's report (GET /api/overview): a range of the workspace's CI at a glance.
import type { OverviewReport, OverviewTotals, SignalsReport } from "@relayrunner/api-types";
import { api } from "./api";
import { reportQuery, resolveRange, type TimeRange } from "./time-range";
import { startOfDay } from "./time-zone";

// `workspaceId` is another workspace an operator picked (GET /api/admin/workspaces/:id/overview);
// without it, the signed-in workspace's.
const baseOf = (workspaceId?: string) =>
  workspaceId ? `/admin/workspaces/${encodeURIComponent(workspaceId)}` : "";

/** The page's own report, a bar a day from the reader's midnight (a week past a month). */
export function getOverview(range: TimeRange, workspaceId?: string) {
  const origin = String(startOfDay(resolveRange(range).from));
  return api<OverviewReport>(`${baseOf(workspaceId)}/overview?${reportQuery(range, { origin })}`);
}

/** The signals beside the report, or null when they can't be read: the page works without them. */
export function getOverviewSignals(range: TimeRange, workspaceId?: string) {
  // Only the Signals page shows the breakdown by person, repository, workflow, etc.
  const query = reportQuery(range, { breakdown: "0" });
  return api<SignalsReport>(`${baseOf(workspaceId)}/signals?${query}`).catch(() => null);
}

/** The change from `before` to `now` in whole percent, or null with nothing to compare. */
export function changeOf(now: number | null, before: number | null | undefined) {
  if (now === null || !before) return null;
  return Math.round(((now - before) / before) * 100);
}

/** What the compared jobs saved against GitHub-hosted runners, or null with none to compare. */
export const savedOf = ({ githubCost, comparedCost }: OverviewTotals) =>
  githubCost === null || comparedCost === null ? null : Math.max(0, githubCost - comparedCost);
