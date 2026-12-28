// The jobs the Router page's estimates are worked out from (job-estimates.ts), a day at a time, and
// what's saved of each finished day. In a module of its own because the job rollup saves the days, and
// the estimates import what the rollup does.
import { sql } from "drizzle-orm";
import { numbersIn } from "../db/values.ts";
import { schema } from "../db/index.ts";
import { DAY_MS } from "../time.ts";
import { type JobOwner, jobRoutingPick, OK, windowWhere } from "./job-sql.ts";
import { newestSamples } from "./job-times.ts";
import type { Window } from "./report-window.ts";
import type { SavedReport } from "./saved-days.ts";

const timing = schema.jobTiming;
const decision = schema.routeDecision;

/** How many days of runs, today's included, the estimates and savings are worked out from. */
export const ESTIMATE_DAYS = 30;
// What every job on a machine counts as asking for. All machines are one runner here, since the
// Router picks whichever is free, and a machine's one-time label (`rr-<id>`) says nothing more.
export const MACHINE_LABELS = ["self-hosted"];

export interface EstimateRow {
  repository_id: number;
  repository: string;
  workflow_name: string | null;
  name: string;
  lane_labels: string;
  lane_group: string | null;
  step: string | null;
  /** The keys of the steps passed over, comma separated. */
  passed: string | null;
  pick: number | null;
  runs: number;
  successes: number;
  samples: string | null;
}

/**
 * The owner's jobs in the window, by where they ran and how the Router placed them: those of
 * `repositoryIds`, or of every repo. When several quiet days are read together, keep their groups
 * separate. readAsked uses the last pick of each day to find a job's relay.
 */
export const historyQuery = (
  owner: JobOwner,
  { from, to }: Window,
  repositoryIds?: number[],
) => sql`
  with jobs as (
    select cast(${timing.completedAt} / ${DAY_MS} as bigint) as utc_day,
      ${timing.repositoryId} as repository_id, ${timing.repositoryFullName} as repository,
      ${timing.workflowName} as workflow_name, ${timing.name} as name, ${timing.labels} as labels,
      ${timing.runnerGroupName} as runner_group_name,
      ${timing.machineId} as machine_id, ${OK} as ok, ${timing.completedAt} as completed_at,
      ${timing.completedAt} - ${timing.startedAt} as run_ms, ${jobRoutingPick} as pick
    from ${timing}
    where ${windowWhere(owner, new Date(from), to)}${
      repositoryIds &&
      sql` and ${timing.repositoryId} in ${numbersIn(JSON.stringify(repositoryIds))}`
    }
  ), placed as (
    select jobs.*, ${decision.id} as pick_id, ${decision.step} as step,
      (select group_concat(json_extract(skip.value, '$.key'))
        from json_each(${decision.skipped}) as skip) as passed,
      -- One group for all machines: each job there has a label of its own.
      jobs.machine_id is not null or coalesce(${decision.step} = 'machine', false) as on_machine
    from jobs left join ${decision} on ${decision.id} = jobs.pick
  )
  select ${repositoryIds ? sql`utc_day,` : sql``} repository_id, min(repository) as repository, workflow_name, name,
    case when on_machine then ${JSON.stringify(MACHINE_LABELS)} else labels end as lane_labels,
    case when on_machine then null else runner_group_name end as lane_group,
    step, passed, max(pick_id) as pick, count(*) as runs, sum(ok) as successes,
    group_concat(case when ok then completed_at || ':' || run_ms || ':' end) as samples
  from placed
  group by utc_day, repository_id, workflow_name, name, lane_labels, lane_group, step, passed`;

/**
 * A finished day, of every repo: one the Router first places a job in later has its earlier jobs
 * count too. Only the samples the estimates can use are kept.
 */
export const savedEstimates: SavedReport<EstimateRow[]> = {
  report: "job-estimates",
  version: 1,
  days: ESTIMATE_DAYS,
  gradual: true,
  read: async (db, installationId, day) => {
    const rows = await db.all<EstimateRow>(historyQuery(installationId, day));
    return rows.map((row) => ({ ...row, samples: newestSamples(row.samples) }));
  },
};
