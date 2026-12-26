// Every finished job as the reports that can't use sums need it, saved a day at a time (saved-days.ts).
// The other saved days and the job rollups hold jobs already added up, so they can't tell who or what
// started one. Here each job still names its run, whose workflow_run row says so: Performance
// filtered by person, branch, trigger or agent, and breakdowns by those, read a row per finished day
// and one per run, not every job in the window.
//
// Database cost: a range of job_timing_installation_idx for the days that aren't saved, an hour or a
// few at a time when busy (day-reads.ts), and the runs' own rows (matching-runs.ts).
import type { RunFilters } from "@relayrunner/api-types";
import { sql } from "drizzle-orm";
import { type Db, schema } from "../db/index.ts";
import { RAW_RETENTION_DAYS } from "../time.ts";
import { readJobsByHour } from "./day-reads.ts";
import {
  FAILED,
  finishedIn,
  groupLabels,
  type JobOwner,
  NOT_PICKED_UP,
  OK,
  RAN,
  RUNNER_FAILED,
  WAIT_MS,
} from "./job-sql.ts";
import { d1Source, type JobSource } from "./job-source.ts";
import { LOOKUP_RUNS, matchingRuns } from "./matching-runs.ts";
import type { Window } from "./report-window.ts";
import type { RunRow } from "./run-filters.ts";
import { eachSavedDay, type SavedReport } from "./saved-days.ts";

const timing = schema.jobTiming;
/** What a job was and what it ran on: many jobs share one. */
export interface JobKind {
  repositoryId: number;
  repository: string;
  workflow: string | null;
  name: string;
  /** JSON, a machine's own label left out (groupLabels). */
  labels: string;
  runnerGroupName: string | null;
  machineId: string | null;
}

/** What `is` adds up, for what the reports' SQL says of a job. */
const IS = { ran: 1, ok: 2, failed: 4, runnerFailed: 8, missed: 16 } as const;
const IS_SQL = {
  ran: RAN,
  ok: OK,
  failed: FAILED,
  runnerFailed: RUNNER_FAILED,
  missed: NOT_PICKED_UP,
};

/** A stretch of jobs: a list per column, with each run and kind of job written once. */
interface Jobs {
  runs: [id: number, attempt: number][];
  kinds: JobKind[];
  /** Each job's place in `runs` and in `kinds`. */
  run: number[];
  kind: number[];
  completedAt: number[];
  /** Start to finish, below 0 when some clock says it finished first. 0 for a job that never ran. */
  runMs: number[];
  /** Queued to started, or null when either is unknown. */
  waitMs: (number | null)[];
  is: number[];
}

type Row = JobKind & {
  runId: number;
  runAttempt: number;
  completedAt: number;
  runMs: number | null;
  waitMs: number | null;
  is: number;
};

const has = Object.entries(IS).map(
  ([key, bit]) =>
    sql`case when ${IS_SQL[key as keyof typeof IS]} then ${sql.raw(`${bit}`)} else 0 end`,
);

/** The jobs a runner ran, picks left out, and the ones no runner took. By run, which packs smaller. */
const jobsQuery = (owner: JobOwner, window: Window) => sql`
  select ${timing.runId} as "runId", ${timing.runAttempt} as "runAttempt",
    ${timing.repositoryId} as "repositoryId", ${timing.repositoryFullName} as repository,
    ${timing.workflowName} as workflow, ${timing.name} as name, ${groupLabels()} as labels,
    ${timing.runnerGroupName} as "runnerGroupName", ${timing.machineId} as "machineId",
    ${timing.completedAt} as "completedAt", ${timing.completedAt} - ${timing.startedAt} as "runMs",
    ${WAIT_MS} as "waitMs", ${sql.join(has, sql` + `)} as "is"
  from ${timing}
  where ${finishedIn(owner, window)} and ((${RAN}) or (${NOT_PICKED_UP}))
  order by ${timing.runId}, ${timing.id}`;

const kindKey = (kind: JobKind) =>
  JSON.stringify([
    kind.repositoryId,
    kind.repository,
    kind.workflow,
    kind.name,
    kind.labels,
    kind.runnerGroupName,
    kind.machineId,
  ]);

/** Gives each new value the next place in `list`, and one seen before its own. */
function places<T>(list: T[]) {
  const found = new Map<string, number>();
  return (key: string, value: () => T) => {
    let place = found.get(key);
    if (place === undefined) {
      place = list.push(value()) - 1;
      found.set(key, place);
    }
    return place;
  };
}

async function readJobs(source: JobSource, window: Window): Promise<Jobs> {
  const rows = await source.all<Row>(jobsQuery(source.owner, window));
  const jobs: Jobs = {
    runs: [],
    kinds: [],
    run: [],
    kind: [],
    completedAt: [],
    runMs: [],
    waitMs: [],
    is: [],
  };
  const runAt = places(jobs.runs);
  const kindAt = places(jobs.kinds);
  // Postgres can answer whole numbers as text.
  for (const row of rows) {
    const { runId, runAttempt } = row;
    jobs.run.push(runAt(`${runId}:${runAttempt}`, () => [Number(runId), Number(runAttempt)]));
    jobs.kind.push(
      kindAt(kindKey(row), () => ({
        repositoryId: Number(row.repositoryId),
        repository: row.repository,
        workflow: row.workflow,
        name: row.name,
        labels: row.labels,
        runnerGroupName: row.runnerGroupName,
        machineId: row.machineId,
      })),
    );
    jobs.completedAt.push(Number(row.completedAt));
    jobs.runMs.push(Number(row.runMs ?? 0));
    jobs.waitMs.push(row.waitMs === null ? null : Number(row.waitMs));
    jobs.is.push(Number(row.is));
  }
  return jobs;
}

/** A finished day. */
export const savedJobs: SavedReport<Jobs> = {
  report: "jobs",
  version: 1,
  days: RAW_RETENTION_DAYS,
  gradual: true,
  read: (db, installationId, day) => readJobs(d1Source(db, installationId), day),
};

/** One finished job. */
export type FoundJob = Record<keyof typeof IS, boolean> & {
  /** The same object for every job of the kind. */
  kind: JobKind;
  runId: number;
  /** Its run's row, when it's stored and `withRuns` or a filter asked for it. */
  run: RunRow | undefined;
  completedAt: number;
  runMs: number;
  waitMs: number | null;
};

/**
 * Calls `visit` with each of the workspace's jobs that finished in the window and match the filters:
 * those a runner ran, picks left out, and those no runner took. A job whose run was never stored
 * matches only a workflow filter. `withRuns` asks for each job's run without a filter on it too, and
 * `repo` keeps one repo's jobs, by its full name.
 */
export async function eachJob(
  db: Db,
  workspaceId: string,
  window: Window,
  {
    filters = {},
    repo,
    withRuns = false,
    source,
  }: { filters?: RunFilters; repo?: string; withRuns?: boolean; source: JobSource },
  visit: (job: FoundJob) => void,
) {
  const ofRepo = (kind: JobKind) => !repo || kind.repository === repo;
  const kinds: JobKind[] = [];
  const kindAt = places(kinds);
  const visitJobs = async (parts: Jobs[]) => {
    const matching = await matchingRuns(
      source,
      filters,
      (ofWorkflow) =>
        parts.flatMap(({ kinds, kind, run, runs }) => {
          const taken = kinds.map((of) => ofWorkflow(of.workflow) && ofRepo(of));
          return run.filter((_, i) => taken[kind[i]!]).map((place) => runs[place]![0]);
        }),
      withRuns,
    );
    for (const part of parts) {
      const runs = part.runs.map(([id, attempt]) => ({
        id,
        has: matching.has(id, attempt),
        row: matching.row(id, attempt),
      }));
      const kindOf = part.kinds.map((kind) =>
        matching.ofWorkflow(kind.workflow) && ofRepo(kind)
          ? kinds[kindAt(kindKey(kind), () => kind)]!
          : null,
      );
      for (let i = 0; i < part.run.length; i += 1) {
        const kind = kindOf[part.kind[i]!];
        const run = runs[part.run[i]!]!;
        if (!kind || !run.has) continue;
        const is = part.is[i]!;
        visit({
          kind,
          runId: run.id,
          run: run.row,
          completedAt: part.completedAt[i]!,
          runMs: part.runMs[i]!,
          waitMs: part.waitMs[i]!,
          ran: (is & IS.ran) > 0,
          ok: (is & IS.ok) > 0,
          failed: (is & IS.failed) > 0,
          runnerFailed: (is & IS.runnerFailed) > 0,
          missed: (is & IS.missed) > 0,
        });
      }
    }
  };

  // As many days together as one lookup's runs, so a long window is never all in memory.
  let waiting: Jobs[] = [];
  let runs = 0;
  const read = (stretch: Window) =>
    readJobsByHour(source, stretch, (part) => readJobs(source, part));
  await eachSavedDay(db, workspaceId, savedJobs, window, { read }, async (day) => {
    if (waiting.length && runs + day.runs.length > LOOKUP_RUNS) {
      await visitJobs(waiting);
      waiting = [];
      runs = 0;
    }
    waiting.push(day);
    runs += day.runs.length;
  });
  await visitJobs(waiting);
}
