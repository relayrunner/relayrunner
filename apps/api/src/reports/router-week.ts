// The rail of the Router page: the jobs one runner order routed in a window, by the provider that ran
// them and the day they finished, what they cost, and the jobs it found nowhere to run.
//
// A job belongs to the order its pick walked: a router config's when its relay named one, otherwise
// its repo's own, otherwise the workspace's.
//
// Database cost: a job_report_day row per finished day (saved-days.ts). The rest of the window, today
// as a rule, is a range of job_timing_installation_idx, a few thousand jobs at a time (day-reads.ts),
// each looking up its run attempt's picks by route_decision_pick_idx and then its pick by id. Then
// unroutableReport's one statement.
import type { RouterWeek, RouterWeekProvider } from "@relayrunner/api-types";
import type { Db } from "../db/index.ts";
import { roundDown } from "../report-cache.ts";
import { utcDay } from "../time.ts";
import { readJobsByDay } from "./day-reads.ts";
import { d1Source } from "./job-source.ts";
import { type Buckets, bucketStarts, type Window } from "./report-window.ts";
import { savedWeek, SLOT_MS, type WeekGroup, weekGroups } from "./router-week-days.ts";
import { readSavedDays } from "./saved-days.ts";
import { unroutableReport } from "./unroutable.ts";

/** Which order's jobs: a router config's, one repo's, or with neither the workspace's. */
export interface RouterScope {
  router?: string;
  repo?: { id: number; fullName: string };
}

/** Whether a group's picks walked the scope's order. */
const walked = (group: WeekGroup, { router, repo }: RouterScope) =>
  router
    ? group.router === router
    : group.router === null && (repo ? group.repositoryId === repo.id : !group.ownOrder);

/** Every order's jobs in the window, which starts on a quarter hour. */
async function readWeek(db: Db, workspaceId: string, { from, to }: Window): Promise<WeekGroup[]> {
  // From the start of the UTC day, so the day the window starts in can come from its saved row too.
  const days = { from: utcDay(from), to };
  const parts = await readSavedDays(db, workspaceId, savedWeek, days, {
    read: (stretch) =>
      readJobsByDay(
        d1Source(db, workspaceId),
        { from: Math.max(from, stretch.from), to: stretch.to },
        (part) => weekGroups(db, workspaceId, part),
      ),
  });
  return parts.flat().flatMap((group) => {
    const slots = group.slots.filter(([slot]) => slot * SLOT_MS >= from);
    return slots.length ? [{ ...group, slots }] : [];
  });
}

/** Null only when neither part has a known cost. */
const addCost = (a: number | null, b: number | null) =>
  a === null && b === null ? null : (a ?? 0) + (b ?? 0);

export async function routerWeek(
  db: Db,
  workspaceId: string,
  asked: Window,
  buckets: Buckets,
  scope: RouterScope = {},
): Promise<RouterWeek> {
  // Jobs are counted by quarter hour, so a window that starts inside one takes all of it.
  const window = { from: roundDown(asked.from, SLOT_MS), to: asked.to };
  const origin = roundDown(buckets.origin, SLOT_MS);
  const starts = bucketStarts(window, { ...buckets, origin });
  const [groups, unroutable] = await Promise.all([
    readWeek(db, workspaceId, window),
    unroutableReport(db, workspaceId, window, scope),
  ]);

  const providers = new Map<string, RouterWeekProvider>();
  for (const { provider, slots } of groups.filter((group) => walked(group, scope))) {
    const entry = providers.get(provider) ?? {
      provider,
      jobs: 0,
      costMicros: null,
      bars: starts.map(() => 0),
    };
    for (const [slot, jobs, cost] of slots) {
      const bar = Math.floor((slot * SLOT_MS - origin) / buckets.bucketMs);
      entry.jobs += jobs;
      entry.costMicros = addCost(entry.costMicros, cost);
      entry.bars[Math.min(starts.length - 1, Math.max(0, bar))]! += jobs;
    }
    providers.set(provider, entry);
  }
  const ran = [...providers.values()].sort(
    (a, b) => b.jobs - a.jobs || a.provider.localeCompare(b.provider),
  );

  return {
    from: window.from,
    to: window.to,
    starts,
    jobs: ran.reduce((sum, { jobs }) => sum + jobs, 0),
    costMicros: ran.reduce<number | null>((sum, each) => addCost(sum, each.costMicros), null),
    providers: ran,
    failed: unroutable.failed,
    reasons: unroutable.reasons,
  };
}
