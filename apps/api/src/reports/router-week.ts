// The rail of the Router page: the jobs one runner order routed in a window, by the provider that ran
// them and the day they finished, what they cost, and the jobs it found nowhere to run. And its Used
// by table: the same jobs by repo and workflow, with the ones that last ran before the window.
//
// A job belongs to the order its pick walked: a router config's when its relay named one, otherwise
// its repo's own, otherwise the workspace's.
//
// Database cost: a range of job_timing_installation_idx, a few thousand jobs at a time
// (day-reads.ts), each looking up its run attempt's picks by route_decision_pick_idx and then its
// pick by id. Then unroutableReport's one statement, and the workspace's auto_job rows, each reading
// its repo's picks around its last one by route_decision_workspace_idx.
import type { RouterUse, RouterWeek, RouterWeekProvider } from "@relayrunner/api-types";
import { sql } from "drizzle-orm";
import { type Db, schema } from "../db/index.ts";
import { readJobsByDay } from "./day-reads.ts";
import { d1Source } from "./job-source.ts";
import { jobRoutingPick, matrixName, windowWhere } from "./job-sql.ts";
import { relayJobOf } from "../routing/auto-jobs.ts";
import { DAY_MS } from "../time.ts";
import { type Buckets, bucketStarts, type Window } from "./report-window.ts";
import { unroutableReport } from "./unroutable.ts";

const job = schema.jobTiming;
const decision = schema.routeDecision;
const relay = schema.routeDecisionRelay;
const auto = schema.autoJob;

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
  repository_id: number;
  repository: string;
  workflow: string | null;
  /** The relay that picked its runner, such as `relay-test (node 24)`, or null from before #1366. */
  relay: string | null;
  /** Its name on GitHub, when the relay's doesn't say which job it is. */
  name: string | null;
  /** Its name on GitHub, or one of its matrix legs'. */
  shown: string;
  last: number;
}

/** The picks that walked the scope's order. */
const walked = ({ router, repo }: RouterScope) =>
  router
    ? sql`${decision.router} = ${router}`
    : repo
      ? sql`${decision.router} is null`
      : sql`${decision.router} is null and not ${decision.ownOrder}`;

/** The jobs in a stretch of the window that walked the scope's order, summed per bar, provider and job. */
export function weekQuery(
  workspaceId: string,
  { from, to }: Window,
  { origin, bucketMs }: Buckets,
  scope: RouterScope,
) {
  const { repo } = scope;
  // cross join: each job finds its pick by id, in that order.
  return sql`
    with jobs as (
      select cast((${job.completedAt} - ${origin}) / ${bucketMs} as integer) as bar,
        ${job.provider} as provider, ${job.costMicros} as cost, ${jobRoutingPick} as pick,
        ${job.repositoryId} as repository_id, ${job.repositoryFullName} as repository,
        ${job.workflowName} as workflow, ${job.name} as name, ${job.completedAt} as completed
      from ${job}
      where ${windowWhere(workspaceId, new Date(from), to)}${
        repo ? sql` and ${job.repositoryId} = ${repo.id}` : sql``
      }
    )
    select jobs.bar as bar, coalesce(jobs.provider, ${decision.step}) as provider,
      count(*) as jobs, sum(jobs.cost) as cost, jobs.repository_id as repository_id,
      max(jobs.repository) as repository, jobs.workflow as workflow, ${relay.job} as relay,
      case when ${relay.job} like 'relay-%' then null else jobs.name end as name,
      max(jobs.name) as shown, max(jobs.completed) as last
    from jobs cross join ${decision} left join ${relay} on ${relay.decisionId} = ${decision.id}
    where ${decision.id} = jobs.pick and ${walked(scope)}
    group by 1, 2, jobs.repository_id, jobs.workflow, ${relay.job}, 9`;
}

// How long a job that stopped running stays in the table, as in listAutoJobs.
const LISTED_MS = 30 * DAY_MS;
// auto_job.last_seen_at is when its last pick started, and the pick's row is saved once it answers.
const PICK_BEFORE_MS = 60_000;
const PICK_AFTER_MS = 10 * 60_000;

interface ListedRow {
  id: number;
  repository_id: number;
  repository: string;
  path: string;
  workflow: string | null;
  relay: string;
  seen: number;
  /** Whether its last pick walked the scope's order. */
  used: number | boolean;
}

/**
 * The jobs the Router page can size, newest first, and whether each one's last pick walked the
 * scope's order. One whose last pick isn't found counts for the workspace's.
 */
const listedQuery = (workspaceId: string, scope: RouterScope, now: number) => sql`
  select ${auto.id} as id, ${auto.repositoryId} as repository_id, ${auto.repository} as repository,
    ${auto.workflowPath} as path, ${auto.workflow} as workflow, ${auto.relayJob} as relay,
    ${auto.lastSeenAt} as seen,
    coalesce((select ${walked(scope)} from ${decision}
      join ${relay} on ${relay.decisionId} = ${decision.id}
      where ${decision.workspaceId} = ${workspaceId}
        and ${decision.createdAt} between ${auto.lastSeenAt} - ${PICK_BEFORE_MS}
          and ${auto.lastSeenAt} + ${PICK_AFTER_MS}
        and ${decision.repositoryId} = ${auto.repositoryId}
        and (${relay.job} = ${auto.relayJob} or ${relay.job} like ${auto.relayJob} || ' (%')
      order by ${decision.createdAt} desc limit 1), ${scope.router ? sql`false` : sql`true`}) as used
  from ${auto}
  where ${auto.workspaceId} = ${workspaceId} and ${auto.lastSeenAt} >= ${now - LISTED_MS}${
    scope.repo ? sql` and ${auto.repositoryId} = ${scope.repo.id}` : sql``
  }
  order by ${auto.lastSeenAt} desc`;

/** A relay's job as its workflow file names it: `test` for `relay-test (node 24)`. */
const routedName = (relayJob: string) => relayJob.replace(/^relay[-_]/, "") || relayJob;
const useKey = (repositoryId: number, workflow: string | null) =>
  JSON.stringify([Number(repositoryId), workflow]);

/** The jobs by repo and workflow, most recently run first. */
function usesOf(rows: WeekRow[], listed: ListedRow[]): RouterUse[] {
  // By the workflow's name: job_timing has no path. Of two files that share one, the last that ran.
  const byRelay = new Map<string, ListedRow>();
  const files = new Map<string, string>();
  for (const row of listed) {
    const workflow = useKey(row.repository_id, row.workflow);
    const key = workflow + row.relay;
    if (!byRelay.has(key)) byRelay.set(key, row);
    if (!files.has(workflow)) files.set(workflow, row.path);
  }
  const uses = new Map<string, RouterUse>();
  const add = (
    row: { repository_id: number; repository: string; workflow: string | null; path?: string },
    job: RouterUse["jobs"][number],
  ) => {
    const key = useKey(row.repository_id, row.workflow);
    let use = uses.get(key);
    if (!use) {
      const path = files.get(key) ?? row.path ?? null;
      use = {
        repositoryId: Number(row.repository_id),
        repository: row.repository,
        workflow: row.workflow ?? path ?? "",
        file: path?.split("/").at(-1) ?? null,
        jobs: [],
        runs: 0,
        lastAt: 0,
      };
      uses.set(key, use);
    }
    use.runs += job.runs;
    use.lastAt = Math.max(use.lastAt, job.lastAt);
    const seen = use.jobs.find(({ name }) => name === job.name);
    if (!seen) return use.jobs.push(job);
    seen.runs += job.runs;
    seen.lastAt = Math.max(seen.lastAt, job.lastAt);
  };
  const ran = new Set<number>();
  for (const row of rows) {
    const relayJob = row.relay === null ? null : relayJobOf(row.relay);
    const auto =
      relayJob === null
        ? undefined
        : byRelay.get(useKey(row.repository_id, row.workflow) + relayJob);
    if (auto) ran.add(auto.id);
    add(row, {
      name: row.name === null ? routedName(relayJob!) : (matrixName(row.name) ?? row.name),
      shown: matrixName(row.shown) ?? row.shown,
      autoJobId: auto?.id ?? null,
      runs: Number(row.jobs),
      lastAt: Number(row.last),
    });
  }
  for (const row of listed)
    if (row.used && !ran.has(row.id))
      add(row, {
        name: routedName(row.relay),
        shown: null,
        autoJobId: row.id,
        runs: 0,
        lastAt: Number(row.seen),
      });
  for (const use of uses.values())
    use.jobs.sort((a, b) => b.runs - a.runs || a.name.localeCompare(b.name));
  return [...uses.values()].sort(
    (a, b) =>
      b.lastAt - a.lastAt ||
      a.repository.localeCompare(b.repository) ||
      a.workflow.localeCompare(b.workflow),
  );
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
  const [parts, unroutable, listed] = await Promise.all([
    readJobsByDay(d1Source(db, workspaceId), window, (part) =>
      db.all<WeekRow>(weekQuery(workspaceId, part, buckets, scope)),
    ),
    unroutableReport(db, workspaceId, window, scope),
    db.all<ListedRow>(listedQuery(workspaceId, scope, window.to)),
  ]);

  const providers = new Map<string, RouterWeekProvider>();
  const rows = parts.flat();
  for (const row of rows) {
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
    uses: usesOf(rows, listed),
  };
}
