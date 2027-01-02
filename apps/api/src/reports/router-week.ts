// The rail of the Router page: the jobs one runner order routed in a window, by the provider that ran
// them and the day they finished, what they cost, and the jobs it found nowhere to run.
//
// A job belongs to the order its pick walked: a router config's when its relay named one, otherwise
// its repo's own, otherwise the workspace's.
//
// Database cost: a range of job_timing_installation_idx, a few thousand jobs at a time
// (day-reads.ts), each looking up its run attempt's picks by route_decision_pick_idx and then its
// pick by id. Then unroutableReport's one statement.
import type { RouterWeek, RouterWeekProvider } from "@relayrunner/api-types";
import { sql } from "drizzle-orm";
import { type Db, schema } from "../db/index.ts";
import { readJobsByDay } from "./day-reads.ts";
import { d1Source } from "./job-source.ts";
import { jobRoutingPick, windowWhere } from "./job-sql.ts";
import { type Buckets, bucketStarts, type Window } from "./report-window.ts";
import { unroutableReport } from "./unroutable.ts";

const job = schema.jobTiming;
const decision = schema.routeDecision;

/** Which order's jobs: a router config's, one repo's, or with neither the workspace's. */
export interface RouterScope {
  router?: string;
  repo?: { id: number; fullName: string };
}

interface WeekRow {
  bar: number;
  provider: string;
  jobs: number;
  cost: number | null;
}

/** The jobs in a stretch of the window that walked the scope's order, summed per bar and provider. */
export function weekQuery(
  workspaceId: string,
  { from, to }: Window,
  { origin, bucketMs }: Buckets,
  { router, repo }: RouterScope,
) {
  const walked = router
    ? sql`${decision.router} = ${router}`
    : repo
      ? sql`${decision.router} is null`
      : sql`${decision.router} is null and not ${decision.ownOrder}`;
  // cross join: each job finds its pick by id, in that order.
  return sql`
    with jobs as (
      select cast((${job.completedAt} - ${origin}) / ${bucketMs} as integer) as bar,
        ${job.provider} as provider, ${job.costMicros} as cost, ${jobRoutingPick} as pick
      from ${job}
      where ${windowWhere(workspaceId, new Date(from), to)}${
        repo ? sql` and ${job.repositoryId} = ${repo.id}` : sql``
      }
    )
    select jobs.bar as bar, coalesce(jobs.provider, ${decision.step}) as provider,
      count(*) as jobs, sum(jobs.cost) as cost
    from jobs cross join ${decision}
    where ${decision.id} = jobs.pick and ${walked}
    group by 1, 2`;
}

/** Null only when neither part has a known cost. */
const addCost = (a: number | null, b: number | null) =>
  a === null && b === null ? null : (a ?? 0) + (b ?? 0);

export async function routerWeek(
  db: Db,
  workspaceId: string,
  window: Window,
  buckets: Buckets,
  scope: RouterScope = {},
): Promise<RouterWeek> {
  const starts = bucketStarts(window, buckets);
  const [parts, unroutable] = await Promise.all([
    readJobsByDay(d1Source(db, workspaceId), window, (part) =>
      db.all<WeekRow>(weekQuery(workspaceId, part, buckets, scope)),
    ),
    unroutableReport(db, workspaceId, window, scope),
  ]);

  const providers = new Map<string, RouterWeekProvider>();
  for (const row of parts.flat()) {
    const entry = providers.get(row.provider) ?? {
      provider: row.provider,
      jobs: 0,
      costMicros: null,
      bars: starts.map(() => 0),
    };
    const jobs = Number(row.jobs);
    entry.jobs += jobs;
    entry.costMicros = addCost(entry.costMicros, row.cost === null ? null : Number(row.cost));
    entry.bars[Math.min(starts.length - 1, Math.max(0, Number(row.bar)))]! += jobs;
    providers.set(row.provider, entry);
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
