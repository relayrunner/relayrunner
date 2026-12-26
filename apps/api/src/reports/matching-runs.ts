// Which of the jobs a report read a day at a time (saved-days.ts) match its filters. A saved day has
// each job's workflow and run, but not who or what started the run: a workflow_run row can still change
// after its jobs finished, so it's read as it is now.
//
// Database cost: a lookup by workflow_run's primary key for each run, and only with a filter on runs
// or `withRows`.
import { hasRunFilters, type RunFilters } from "@relayrunner/api-types";
import { sql } from "drizzle-orm";
import { schema } from "../db/index.ts";
import { type JobSource, selectRows } from "./job-source.ts";
import { inWorkspace } from "./job-sql.ts";
import { runFilterSql, type RunRow } from "./run-filters.ts";

const runs = schema.workflowRun;

const runRowColumns = {
  id: runs.id,
  runAttempt: runs.runAttempt,
  startedByLogin: runs.startedByLogin,
  actorLogin: runs.actorLogin,
  headBranch: runs.headBranch,
  event: runs.event,
  agent: runs.agent,
};

// Runs looked up by one query. Their ids are written into it, and D1 takes a statement of up to
// 100 KB.
export const LOOKUP_RUNS = 5_000;

export interface MatchingRuns {
  /** Whether the filters take this workflow's runs. */
  ofWorkflow: (workflow: string | null) => boolean;
  /** Whether they take a run by who and what started it. One that was never stored has neither. */
  has: (id: number, attempt: number) => boolean;
  /** The run's row, when it's stored, matches, and was looked up. */
  row: (id: number, attempt: number) => RunRow | undefined;
}

interface Lookup {
  /** Every run asked about, found or not. */
  asked: Set<number>;
  found: Map<string, RunRow>;
}

// What each request's source has looked up, by filters: Performance asks about the same runs for its
// job times and for its whole runs. Without a filter every run is found, too many rows to hold on to.
const looked = new WeakMap<JobSource, Map<string, Lookup>>();

function lookupFor(source: JobSource, filters: RunFilters): Lookup {
  const lookup = { asked: new Set<number>(), found: new Map<string, RunRow>() };
  if (!hasRunFilters(filters)) return lookup;
  const kept = looked.get(source) ?? new Map<string, Lookup>();
  looked.set(source, kept);
  const key = JSON.stringify(filters);
  const last = kept.get(key);
  if (!last) kept.set(key, lookup);
  return last ?? lookup;
}

/**
 * What decides whether a job matches the filters. `idsOf` lists the runs that may be asked about: those
 * of the workflows its argument takes. `withRows` looks the runs up without a filter on them too.
 */
export async function matchingRuns(
  source: JobSource,
  { workflow: only, ...ofRuns }: RunFilters,
  idsOf: (ofWorkflow: MatchingRuns["ofWorkflow"]) => number[],
  withRows = false,
): Promise<MatchingRuns> {
  const ofWorkflow = (workflow: string | null) => !only || workflow === only;
  const byRun = hasRunFilters(ofRuns);
  const { asked, found } = lookupFor(source, ofRuns);
  const wanted =
    byRun || withRows ? [...new Set(idsOf(ofWorkflow))].filter((id) => !asked.has(id)) : [];
  // The + keeps SQLite from reading all of the installation's runs by its index instead.
  const ofOwner = inWorkspace(source.owner, sql`+${runs.installationId}`);
  // One after another, so other queries get in between. The cross join makes D1 look up each run by its
  // key. Given a long `in (…)` list, it reads the whole table when its statistics say that's small.
  for (let i = 0; i < wanted.length; i += LOOKUP_RUNS) {
    const some = wanted.slice(i, i + LOOKUP_RUNS).map(Number);
    const rows = await selectRows(
      source,
      runRowColumns,
      sql`from (values ${sql.raw(some.map((id) => `(${id})`).join())}) as wanted cross join ${runs}
        where ${runs.id} = wanted.column1 and ${ofOwner}
          and ${runFilterSql(ofRuns)}`,
    );
    for (const id of some) asked.add(id);
    for (const row of rows) found.set(`${row.id}:${row.runAttempt}`, row);
  }
  const row = (id: number, attempt: number) => found.get(`${id}:${attempt}`);
  return { ofWorkflow, row, has: (id, attempt) => !byRun || row(id, attempt) !== undefined };
}
