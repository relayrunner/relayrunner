// Each run's finished jobs as the Performance page's Workflows tab needs them, for its whole-run times
// (runs.ts, which works out the Runs page's usual times from them too) and costs
// (workflow-compare.ts), and what's saved of each finished day (saved-days.ts). In
// a module of its own because the job rollup saves the days, and those reports import what the rollup
// does.
//
// Only jobs are saved. A run's own row (workflow_run) can still change days after its jobs finished,
// so it's always read as it is now.
//
// Database cost: the days that aren't saved are one range of job_timing_installation_idx, read a day
// at a time when busy (day-reads.ts), grouped by run and runner.
import { hasRunFilters, type RunFilters } from "@relayrunner/api-types";
import { sql } from "drizzle-orm";
import { type Db, schema } from "../db/index.ts";
import { RAW_RETENTION_DAYS } from "../time.ts";
import { readJobsByDay } from "./day-reads.ts";
import {
  BILLED_MINUTES,
  countIf,
  DURATION_MS,
  finishedIn,
  groupLabels,
  type JobOwner,
  OK,
  PICK,
  RAN_ON_RUNNER,
  SPANS,
} from "./job-sql.ts";
import { d1Source, type JobSource } from "./job-source.ts";
import { matchingRuns } from "./matching-runs.ts";
import type { Window } from "./report-window.ts";
import { readSavedDays, type SavedReport } from "./saved-days.ts";

const timing = schema.jobTiming;

/** A run's finished jobs that asked for one runner and ran on it, or never ran. */
export interface RunPart {
  repository_id: number;
  run_id: number;
  run_attempt: number;
  workflow_name: string | null;
  labels: string;
  runner_group_name: string | null;
  machine_id: string | null;
  /** 1 for the run's picks, which only route it: they count toward its result, not as jobs. */
  pick: number;
  failed: number;
  timed_out: number;
  cancelled: number;
  first_queued: number | null;
  last_completed: number;
  /** When its jobs ran (SPANS). */
  spans: string | null;
  /** Its jobs a runner ran, and how many of those passed. The rest is about those too. */
  ran: number;
  ok: number;
  billed: number | null;
  run_ms: number | null;
  /** From the first one queued to the last one done, where that isn't first_queued and last_completed. */
  ran_from: number | null;
  ran_to: number | null;
}

const QUEUED_AT = sql`coalesce(${timing.queuedAt}, ${timing.startedAt})`;

const partsQuery = (owner: JobOwner, window: Window) => sql`
  select ${timing.repositoryId} as repository_id, ${timing.runId} as run_id,
    ${timing.runAttempt} as run_attempt, min(${timing.workflowName}) as workflow_name,
    ${groupLabels()} as part_labels, ${timing.runnerGroupName} as runner_group_name,
    ${timing.machineId} as machine_id, max(case when ${PICK} then 1 else 0 end) as pick,
    ${countIf(sql`${timing.conclusion} = 'failure'`)} as failed,
    ${countIf(sql`${timing.conclusion} = 'timed_out'`)} as timed_out,
    ${countIf(sql`${timing.conclusion} = 'cancelled'`)} as cancelled,
    min(${QUEUED_AT}) as first_queued, max(${timing.completedAt}) as last_completed,
    ${SPANS} as spans,
    ${countIf(RAN_ON_RUNNER)} as ran,
    ${countIf(sql`${RAN_ON_RUNNER} and ${OK}`)} as ok,
    sum(case when ${RAN_ON_RUNNER} then ${BILLED_MINUTES} end) as billed,
    sum(case when ${RAN_ON_RUNNER} then ${DURATION_MS} end) as run_ms,
    nullif(min(case when ${RAN_ON_RUNNER} then ${QUEUED_AT} end), min(${QUEUED_AT})) as ran_from,
    nullif(max(case when ${RAN_ON_RUNNER} then ${timing.completedAt} end),
      max(${timing.completedAt})) as ran_to
  from ${timing}
  where ${finishedIn(owner, window)}
  group by ${timing.repositoryId}, ${timing.runId}, ${timing.runAttempt}, part_labels,
    ${timing.runnerGroupName}, ${timing.machineId}`;

const readParts = async (source: JobSource, window: Window) => {
  type Row = Omit<RunPart, "labels"> & { part_labels: string };
  const rows = await source.all<Row>(partsQuery(source.owner, window));
  return rows.map(({ part_labels, ...row }): RunPart => ({ ...row, labels: part_labels }));
};

type Span = [from: number, to: number];

export const parseSpans = (spans: string | null): Span[] =>
  (spans ? spans.split(",") : []).map((span) => span.split(":").map(Number) as Span);

/** The stretches the spans cover, oldest first: overlapping ones as one, and none left empty. */
export function covered(spans: Span[]): Span[] {
  const stretches: Span[] = [];
  for (const [from, to] of spans.filter(([from, to]) => to > from).sort((a, b) => a[0] - b[0])) {
    const last = stretches.at(-1);
    if (last && from <= last[1]) last[1] = Math.max(last[1], to);
    else stretches.push([from, to]);
  }
  return stretches;
}

/** A day's parts as a list per column, which packs into about half as much as a list of parts. */
type Columns = { [K in keyof RunPart]: RunPart[K][] };

const COLUMNS = [
  "repository_id",
  "run_id",
  "run_attempt",
  "workflow_name",
  "labels",
  "runner_group_name",
  "machine_id",
  "pick",
  "failed",
  "timed_out",
  "cancelled",
  "first_queued",
  "last_completed",
  "spans",
  "ran",
  "ok",
  "billed",
  "run_ms",
  "ran_from",
  "ran_to",
] as const satisfies (keyof RunPart)[];

const toColumns = (parts: RunPart[]) =>
  Object.fromEntries(COLUMNS.map((name) => [name, parts.map((part) => part[name])])) as Columns;

/** Unpack the selected runs without allocating an array for every field. */
function fromColumns(columns: Columns, places?: number[]): RunPart[] {
  const parts: RunPart[] = [];
  const size = places?.length ?? columns.run_id.length;
  for (let i = 0; i < size; i++) {
    const at = places?.[i] ?? i;
    const part: Partial<Record<keyof RunPart, RunPart[keyof RunPart]>> = {};
    for (const name of COLUMNS) part[name] = columns[name][at];
    parts.push(part as RunPart);
  }
  return parts;
}

/** A finished day. */
export const savedRunParts: SavedReport<Columns> = {
  report: "run-parts",
  version: 1,
  days: RAW_RETENTION_DAYS,
  // Catching up a day a minute, for every installation at once, overloaded D1: each of those runs does
  // the rest of the hourly rollup too.
  gradual: true,
  read: async (db, installationId, day) => {
    const parts = await readParts(d1Source(db, installationId), day);
    return toColumns(
      parts.map((part) => ({
        ...part,
        // A matrix's jobs mostly run side by side, so where any ran is much shorter than each one's.
        spans:
          covered(parseSpans(part.spans))
            .map((span) => span.join(":"))
            .join(",") || null,
      })),
    );
  },
};

/**
 * The workspace's jobs that finished in the window, by run and runner: those whose run matches the
 * filters. A run whose jobs finished on both sides of a midnight has parts from each.
 */
export async function readRunParts(
  db: Db,
  workspaceId: string,
  window: Window,
  filters: RunFilters,
  source: JobSource,
): Promise<RunPart[]> {
  const read = (stretch: Window) =>
    readJobsByDay(source, stretch, (part) => readParts(source, part));
  // For the default view every run matches. Only saved days need unpacking.
  if (!hasRunFilters(filters)) {
    const days = await readSavedDays<Columns | RunPart[]>(db, workspaceId, savedRunParts, window, {
      read,
    });
    return days.flatMap((day) => (Array.isArray(day) ? day : fromColumns(day)));
  }
  const days = await readSavedDays(db, workspaceId, savedRunParts, window, {
    read: async (stretch) => (await read(stretch)).map(toColumns),
  });
  const ofWorkflow = (day: Columns, takes: (workflow: string | null) => boolean) =>
    [...day.workflow_name.keys()].filter((i) => takes(day.workflow_name[i]!));
  const matching = await matchingRuns(source, filters, (takes) =>
    days.flatMap((day) => ofWorkflow(day, takes).map((i) => Number(day.run_id[i]))),
  );
  return days.flatMap((day) =>
    fromColumns(
      day,
      ofWorkflow(day, matching.ofWorkflow).filter((i) =>
        matching.has(Number(day.run_id[i]), Number(day.run_attempt[i])),
      ),
    ),
  );
}
