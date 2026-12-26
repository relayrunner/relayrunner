// Every finished job, saved a day at a time (saved-days.ts), for the reports that can't use sums. The
// other saved days and the job rollups hold jobs already added up, so they can't tell who or what
// started one. Here each job still names its run, and the run's workflow_run row says so. No report
// reads these yet: Performance filtered by person, branch, trigger or agent, and breakdowns by those,
// are next, once every day is saved (#1388).
//
// Only jobs are saved. A run's own row can still change after its jobs finished.
//
// Database cost: a day at a time of job_timing_installation_idx.
import { sql } from "drizzle-orm";
import { schema } from "../db/index.ts";
import { RAW_RETENTION_DAYS } from "../time.ts";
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
import type { Window } from "./report-window.ts";
import type { SavedReport } from "./saved-days.ts";

const timing = schema.jobTiming;

/** What a job was and what it ran on: many jobs share one. */
interface JobKind {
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
