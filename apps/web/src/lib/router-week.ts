// The Router page's rail (GET /api/workspaces/:id/router-week): the jobs the order on show routed
// over the last week, a day at a time.
import type { RouterWeek } from "@relayrunner/api-types";
import { api } from "@/lib/api";
import { pageQuery } from "@/lib/query";
import { startOfDay } from "@/lib/time-zone";

export const WEEK_DAYS = 7;

/** The last WEEK_DAYS days, today included, from the reader's midnight. */
export const routerWeekQuery = (
  workspaceId: string,
  { repo, router }: { repo?: string; router?: string },
) =>
  pageQuery(["router-week", workspaceId, repo ?? null, router ?? null], () => {
    const now = Date.now();
    const from = startOfDay(now, 1 - WEEK_DAYS);
    const query = new URLSearchParams({ from: `${from}`, to: `${now}`, origin: `${from}` });
    if (router) query.set("router", router);
    else if (repo) query.set("repo", repo);
    return api<RouterWeek>(`/workspaces/${encodeURIComponent(workspaceId)}/router-week?${query}`);
  });
