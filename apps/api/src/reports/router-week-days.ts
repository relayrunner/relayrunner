// The jobs the Router page's week is summed from (router-week.ts), and what's saved of each finished
// day. In a module of its own because the job rollup saves the days.
import { sql } from "drizzle-orm";
import { type Db, schema } from "../db/index.ts";
import { HOUR_MS } from "../time.ts";
import { type JobOwner, jobRoutingPick, windowWhere } from "./job-sql.ts";
import type { Window } from "./report-window.ts";
import type { SavedReport } from "./saved-days.ts";

const job = schema.jobTiming;
const decision = schema.routeDecision;

/** Jobs are counted by the quarter hour they finished in: every time zone's midnight is on one. */
export const SLOT_MS = HOUR_MS / 4;

/** The jobs of one repo, order and provider. */
export interface WeekGroup {
  /** The router config their picks walked, or null for the repo's own order or the workspace's. */
  router: string | null;
  ownOrder: boolean;
  repositoryId: number;
  provider: string;
  /** Each quarter hour with jobs (its number since the epoch), how many, and their known cost. */
  slots: [slot: number, jobs: number, costMicros: number | null][];
}

interface SlotRow {
  slot: number;
  router: string | null;
  own_order: number | boolean;
  repository_id: number;
  provider: string;
  jobs: number;
  cost: number | null;
}

/** The owner's routed jobs in a stretch of time, in every order. */
export async function weekGroups(
  db: Db,
  owner: JobOwner,
  { from, to }: Window,
): Promise<WeekGroup[]> {
  // cross join: each job finds its pick by id, in that order.
  const rows = await db.all<SlotRow>(sql`
    with jobs as (
      select cast(${job.completedAt} / ${SLOT_MS} as integer) as slot,
        ${job.provider} as provider, ${job.costMicros} as cost, ${jobRoutingPick} as pick,
        ${job.repositoryId} as repository_id
      from ${job}
      where ${windowWhere(owner, new Date(from), to)}
    )
    select jobs.slot as slot, ${decision.router} as router, ${decision.ownOrder} as own_order,
      jobs.repository_id as repository_id, coalesce(jobs.provider, ${decision.step}) as provider,
      count(*) as jobs, sum(jobs.cost) as cost
    from jobs cross join ${decision}
    where ${decision.id} = jobs.pick
    group by 1, 2, 3, 4, 5`);
  const groups = new Map<string, WeekGroup>();
  for (const row of rows) {
    const group = {
      router: row.router,
      ownOrder: Boolean(Number(row.own_order)),
      repositoryId: Number(row.repository_id),
      provider: row.provider,
    };
    const key = JSON.stringify(group);
    let into = groups.get(key);
    if (!into) groups.set(key, (into = { ...group, slots: [] }));
    into.slots.push([
      Number(row.slot),
      Number(row.jobs),
      row.cost === null ? null : Number(row.cost),
    ]);
  }
  return [...groups.values()];
}

export const savedWeek: SavedReport<WeekGroup[]> = {
  report: "router-week",
  version: 1,
  // The page's 7 days from the reader's midnight touch at most 8 UTC days.
  days: 8,
  gradual: true,
  read: weekGroups,
};
