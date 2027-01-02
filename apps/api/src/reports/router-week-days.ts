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
const relay = schema.routeDecisionRelay;

/** Jobs are counted by the quarter hour they finished in: every time zone's midnight is on one. */
export const SLOT_MS = HOUR_MS / 4;

/** One job's runs in an order, on a provider. */
export interface WeekGroup {
  /** The router config their picks walked, or null for the repo's own order or the workspace's. */
  router: string | null;
  ownOrder: boolean;
  repositoryId: number;
  repository: string;
  workflow: string | null;
  /** The relay that picked its runner, such as `relay-test (node 24)`, or null from before #1366. */
  relay: string | null;
  /** Its name on GitHub, when the relay's doesn't say which job it is. */
  name: string | null;
  /** Its name on GitHub, or one of its matrix legs'. */
  shown: string;
  /** When the last one finished. */
  last: number;
  provider: string;
  /** Each quarter hour with jobs (its number since the epoch), how many, and their known cost. */
  slots: [slot: number, jobs: number, costMicros: number | null][];
}

interface SlotRow {
  slot: number;
  router: string | null;
  own_order: number | boolean;
  repository_id: number;
  repository: string;
  workflow: string | null;
  relay: string | null;
  name: string | null;
  shown: string;
  last: number;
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
        ${job.repositoryId} as repository_id, ${job.repositoryFullName} as repository,
        ${job.workflowName} as workflow, ${job.name} as name, ${job.completedAt} as completed
      from ${job}
      where ${windowWhere(owner, new Date(from), to)}
    )
    select jobs.slot as slot, ${decision.router} as router, ${decision.ownOrder} as own_order,
      jobs.repository_id as repository_id, coalesce(jobs.provider, ${decision.step}) as provider,
      jobs.workflow as workflow, ${relay.job} as relay,
      case when ${relay.job} like 'relay-%' then null else jobs.name end as name,
      max(jobs.repository) as repository, max(jobs.name) as shown, max(jobs.completed) as last,
      count(*) as jobs, sum(jobs.cost) as cost
    from jobs cross join ${decision} left join ${relay} on ${relay.decisionId} = ${decision.id}
    where ${decision.id} = jobs.pick
    group by 1, 2, 3, 4, 5, 6, 7, 8`);
  const groups = new Map<string, WeekGroup>();
  for (const row of rows) {
    const key = JSON.stringify([
      row.router,
      Number(row.own_order),
      row.repository_id,
      row.provider,
      row.workflow,
      row.relay,
      row.name,
    ]);
    const group = groups.get(key) ?? {
      router: row.router,
      ownOrder: Boolean(Number(row.own_order)),
      repositoryId: Number(row.repository_id),
      repository: row.repository,
      workflow: row.workflow,
      relay: row.relay,
      name: row.name,
      shown: row.shown,
      last: 0,
      provider: row.provider,
      slots: [],
    };
    groups.set(key, group);
    group.last = Math.max(group.last, Number(row.last));
    group.slots.push([
      Number(row.slot),
      Number(row.jobs),
      row.cost === null ? null : Number(row.cost),
    ]);
  }
  return [...groups.values()];
}

export const savedWeek: SavedReport<WeekGroup[]> = {
  report: "router-week",
  version: 2,
  // The page's 7 days from the reader's midnight touch at most 8 UTC days.
  days: 8,
  gradual: true,
  read: weekGroups,
};
