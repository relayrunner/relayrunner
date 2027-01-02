// The rail of the Router page: the jobs one runner order routed in a window, by the provider that ran
// them and the day they finished, what they cost, and the jobs it found nowhere to run. And its Used
// by table: the same jobs by repo and workflow, with the ones that last ran before the window.
//
// A job belongs to the order its pick walked: a router config's when its relay named one or its repo is
// linked to one, otherwise its repo's own, otherwise the workspace's.
//
// Database cost: a job_report_day row per finished day (saved-days.ts). The rest of the window, today
// as a rule, is a range of job_timing_installation_idx, a few thousand jobs at a time (day-reads.ts),
// each looking up its run attempt's picks by route_decision_pick_idx and then its pick by id. Then
// unroutableReport's one statement, the workspace's auto_job rows, and for those with no job in the
// window their repo's picks around their last one, by route_decision_workspace_idx.
import type { RouterUse, RouterWeek, RouterWeekProvider } from "@relayrunner/api-types";
import { inArray, sql } from "drizzle-orm";
import { type Db, schema } from "../db/index.ts";
import { numbersIn } from "../db/values.ts";
import { roundDown } from "../report-cache.ts";
import { relayJobOf } from "../routing/auto-jobs.ts";
import { DAY_MS, utcDay } from "../time.ts";
import { readJobsByDay } from "./day-reads.ts";
import { d1Source } from "./job-source.ts";
import { matrixName } from "./job-sql.ts";
import { type Buckets, bucketStarts, type Window } from "./report-window.ts";
import { savedWeek, SLOT_MS, type WeekGroup, weekGroups } from "./router-week-days.ts";
import { readSavedDays } from "./saved-days.ts";
import { unroutableReport } from "./unroutable.ts";

const decision = schema.routeDecision;
const relay = schema.routeDecisionRelay;
const auto = schema.autoJob;
const run = schema.workflowRun;

/** Which order's jobs: a router's, one repo's, or with neither the first router's. */
export interface RouterScope {
  router?: string;
  /** The workspace's first router, whose jobs' picks have no router unless their relay named it. */
  first?: boolean;
  /** The router jobs walk when their relay names none, which also counts the ones that failed before any order. */
  isDefault?: boolean;
  /** The repos whose jobs walk it without naming it (repo_router). */
  linked?: { id: number; fullName: string }[];
  repo?: { id: number; fullName: string };
}

/** Whether a group's picks walked the scope's order. */
const walked = (group: WeekGroup, { router, first, linked = [], repo }: RouterScope) => {
  if (first && !group.ownOrder && !group.router) return true;
  // A linked repo's jobs count under any name: the config's now, one from before a rename, or none
  // from when the order was the repo's own.
  if (router)
    return (
      group.router === router ||
      (group.ownOrder && linked.some(({ id }) => id === group.repositoryId))
    );
  if (repo) return group.repositoryId === repo.id && (group.ownOrder || !group.router);
  return !group.ownOrder && !group.router;
};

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
}

/** The jobs the Router page can size, newest first. */
const listedQuery = (workspaceId: string, { repo }: RouterScope, now: number) => sql`
  select ${auto.id} as id, ${auto.repositoryId} as repository_id, ${auto.repository} as repository,
    ${auto.workflowPath} as path, ${auto.workflow} as workflow, ${auto.relayJob} as relay,
    ${auto.lastSeenAt} as seen
  from ${auto}
  where ${auto.workspaceId} = ${workspaceId} and ${auto.lastSeenAt} >= ${now - LISTED_MS}${
    repo ? sql` and ${auto.repositoryId} = ${repo.id}` : sql``
  }
  order by ${auto.lastSeenAt} desc`;

/**
 * Which of `ids` last had a pick that walked the scope's order, and whether its relay named no router.
 * One whose last pick isn't found counts for the first router's.
 */
async function lastUsed(
  db: Db,
  workspaceId: string,
  { router, first = !router, linked = [], repo }: RouterScope,
  ids: number[],
) {
  if (!ids.length) return new Map<number, { unnamed: boolean }>();
  const firsts = sql`(${decision.router} is null and not ${decision.ownOrder})`;
  const order = router
    ? sql`(coalesce(${decision.router} = ${router}, false)${first ? sql` or ${firsts}` : sql``}${
        linked.length
          ? sql` or (${decision.ownOrder} and ${inArray(
              decision.repositoryId,
              linked.map(({ id }) => id),
            )})`
          : sql``
      })`
    : repo
      ? sql`(${decision.router} is null or ${decision.ownOrder})`
      : firsts;
  const rows = await db.all<{ id: number; used: number }>(sql`
    select ${auto.id} as id, coalesce((select case when not ${order} then 0
        when ${decision.ownOrder} or ${decision.router} is null then 2 else 1 end from ${decision}
      join ${relay} on ${relay.decisionId} = ${decision.id}
      where ${decision.workspaceId} = ${workspaceId}
        and ${decision.createdAt} between ${auto.lastSeenAt} - ${PICK_BEFORE_MS}
          and ${auto.lastSeenAt} + ${PICK_AFTER_MS}
        and ${decision.repositoryId} = ${auto.repositoryId}
        -- Another workflow's relay can have the same name.
        and not exists (select 1 from ${run}
          where ${run.id} = ${decision.runId} and ${run.workflowName} <> ${auto.workflow})
        and (${relay.job} = ${auto.relayJob} or ${relay.job} like ${auto.relayJob} || ' (%')
      order by ${decision.createdAt} desc limit 1), ${first ? 1 : 0}) as used
    from ${auto}
    where ${auto.id} in ${numbersIn(JSON.stringify(ids))}`);
  return new Map(
    rows
      .filter(({ used }) => Number(used))
      .map(({ id, used }) => [Number(id), { unnamed: Number(used) === 2 }]),
  );
}

/** A relay's job as its workflow file names it: `test` for `relay-test (node 24)`. */
const routedName = (relayJob: string) => relayJob.replace(/^relay[-_]/, "") || relayJob;
const useKey = (repositoryId: number, workflow: string | null) =>
  JSON.stringify([Number(repositoryId), workflow]);

/** The scope's jobs by repo and workflow, most recently run first. `groups` are every order's. */
async function usesOf(
  db: Db,
  workspaceId: string,
  scope: RouterScope,
  groups: WeekGroup[],
  listed: ListedRow[],
): Promise<RouterUse[]> {
  // By the workflow's name: job_timing has no path. Of two files that share one, the last that ran.
  const byRelay = new Map<string, ListedRow>();
  const files = new Map<string, string>();
  for (const row of listed) {
    const workflow = useKey(row.repository_id, row.workflow);
    const key = workflow + row.relay;
    if (!byRelay.has(key)) byRelay.set(key, row);
    if (!files.has(workflow)) files.set(workflow, row.path);
  }
  type Job = RouterUse["jobs"][number];
  const uses = new Map<string, Omit<RouterUse, "jobs"> & { jobs: Map<string, Job> }>();
  const add = (
    key: string,
    row: { repository_id: number; repository: string; workflow: string | null; path?: string },
    job: Job,
  ) => {
    let use = uses.get(key);
    if (!use) {
      const path = files.get(key) ?? row.path ?? null;
      use = {
        repositoryId: Number(row.repository_id),
        repository: row.repository,
        workflow: row.workflow ?? path ?? "",
        file: path?.split("/").at(-1) ?? null,
        jobs: new Map(),
        runs: 0,
        lastAt: 0,
      };
      uses.set(key, use);
    }
    use.runs += job.runs;
    use.lastAt = Math.max(use.lastAt, job.lastAt);
    const seen = use.jobs.get(job.name);
    if (!seen) use.jobs.set(job.name, job);
    else {
      seen.runs += job.runs;
      if (job.lastAt > seen.lastAt) seen.unnamed = job.unnamed;
      seen.lastAt = Math.max(seen.lastAt, job.lastAt);
    }
  };
  const ran = new Set<number>();
  for (const group of groups) {
    const relayJob = group.relay === null ? null : relayJobOf(group.relay);
    const key = useKey(group.repositoryId, group.workflow);
    const found = relayJob === null ? undefined : byRelay.get(key + relayJob);
    if (found) ran.add(found.id);
    if (!walked(group, scope)) continue;
    add(
      key,
      {
        repository_id: group.repositoryId,
        repository: group.repository,
        workflow: group.workflow,
      },
      {
        name: group.name === null ? routedName(relayJob!) : (matrixName(group.name) ?? group.name),
        shown: matrixName(group.shown) ?? group.shown,
        autoJobId: found?.id ?? null,
        runs: group.slots.reduce((sum, [, jobs]) => sum + jobs, 0),
        lastAt: group.last,
        ...(scope.router && (group.ownOrder || !group.router) && { unnamed: true as const }),
      },
    );
  }
  const idle = listed.filter((row) => !ran.has(row.id));
  const used = await lastUsed(
    db,
    workspaceId,
    scope,
    idle.map((row) => row.id),
  );
  for (const row of idle) {
    const last = used.get(Number(row.id));
    if (last)
      add(useKey(row.repository_id, row.workflow), row, {
        name: routedName(row.relay),
        shown: null,
        autoJobId: row.id,
        runs: 0,
        lastAt: Number(row.seen),
        ...(scope.router && last.unnamed && { unnamed: true as const }),
      });
  }
  return [...uses.values()]
    .map(({ jobs, ...use }) => ({
      ...use,
      jobs: [...jobs.values()].sort((a, b) => b.runs - a.runs || a.name.localeCompare(b.name)),
    }))
    .sort(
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
  asked: Window,
  buckets: Buckets,
  scope: RouterScope = {},
): Promise<RouterWeek> {
  // Jobs are counted by quarter hour, so a window that starts inside one takes all of it.
  const window = { from: roundDown(asked.from, SLOT_MS), to: asked.to };
  const origin = roundDown(buckets.origin, SLOT_MS);
  const starts = bucketStarts(window, { ...buckets, origin });
  const [groups, unroutable, listed] = await Promise.all([
    readWeek(db, workspaceId, window),
    unroutableReport(db, workspaceId, window, scope),
    db.all<ListedRow>(listedQuery(workspaceId, scope, window.to)),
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
    uses: await usesOf(db, workspaceId, scope, groups, listed),
  };
}
