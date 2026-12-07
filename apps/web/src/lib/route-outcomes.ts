// The Router page's routing outcomes (GET /api/workspaces/:id/route-outcomes): how the Router
// placed the workspace's runs over the last week, a day at a time.
import type { MoveReason } from "@relayrunner/activity";
import { api } from "@/lib/api";
import { startOfDay } from "@/lib/time-zone";
import type { OutcomeBucket, OutcomeCounts, RouteOutcomes } from "@relayrunner/api-types";
export type { OutcomeBucket, OutcomeCounts, RouteOutcomes };

export type { MoveReason };

export const OUTCOME_DAYS = 7;

/** The last OUTCOME_DAYS days, today included, from the reader's midnight. */
export function getRouteOutcomes(workspaceId: string, now = Date.now()) {
  const from = startOfDay(now, 1 - OUTCOME_DAYS);
  return api<RouteOutcomes>(
    `/workspaces/${encodeURIComponent(workspaceId)}/route-outcomes?from=${from}&to=${now}&origin=${from}`,
  );
}
